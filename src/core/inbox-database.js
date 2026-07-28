import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { clampInt, nowIso } from './utils.js';

const DATABASE_VERSION = 1;

function json(value, fallback = null) {
  if (value === undefined) return fallback === null ? null : JSON.stringify(fallback);
  return value === null ? null : JSON.stringify(value);
}

function parseJson(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function bool(value) {
  return value ? 1 : 0;
}

function identifier(value) {
  return value === null || value === undefined || value === '' ? null : String(value);
}

function normalizeFolder(value) {
  const folder = String(value || 'primary').trim().toLowerCase();
  if (folder === 'main') return 'primary';
  return ['primary', 'general', 'requests', 'system'].includes(folder) ? folder : 'other';
}

function placeholders(values) {
  return values.map(() => '?').join(', ');
}

export class InboxDatabase {
  constructor({ rootDir = './inbox-data', databaseFile, now = nowIso } = {}) {
    this.rootDir = path.resolve(rootDir);
    this.mediaDir = path.join(this.rootDir, 'media');
    this.databaseFile = path.resolve(databaseFile || path.join(this.rootDir, 'instagram.sqlite'));
    this.now = now;
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.rootDir, 0o700);
    fs.chmodSync(this.mediaDir, 0o700);
    this.db = new Database(this.databaseFile);
    fs.chmodSync(this.databaseFile, 0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('synchronous = NORMAL');
    this.#migrate();
    this.#prepare();
  }

  #migrate() {
    const current = this.db.pragma('user_version', { simple: true });
    if (current > DATABASE_VERSION) {
      throw new Error(`Inbox database version ${current} is newer than supported version ${DATABASE_VERSION}.`);
    }
    if (current < 1) {
      this.db.exec(`
        CREATE TABLE accounts (
          account_id TEXT PRIMARY KEY, username TEXT, full_name TEXT,
          profile_image_url TEXT, synced_at TEXT NOT NULL
        );
        CREATE TABLE threads (
          thread_id TEXT PRIMARY KEY, account_id TEXT, title TEXT, target_username TEXT,
          is_group INTEGER NOT NULL DEFAULT 0, folder TEXT NOT NULL DEFAULT 'primary',
          pending INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0,
          marked_unread INTEGER NOT NULL DEFAULT 0, last_activity_at TEXT,
          last_synced_at TEXT NOT NULL, oldest_cursor TEXT, newest_cursor TEXT,
          has_older INTEGER NOT NULL DEFAULT 0, has_newer INTEGER NOT NULL DEFAULT 0,
          raw_state_json TEXT,
          FOREIGN KEY(account_id) REFERENCES accounts(account_id) ON DELETE SET NULL
        );
        CREATE INDEX threads_folder_activity ON threads(folder, last_activity_at DESC);
        CREATE TABLE participants (
          thread_id TEXT NOT NULL, user_id TEXT NOT NULL, username TEXT, full_name TEXT,
          profile_image_url TEXT, is_viewer INTEGER NOT NULL DEFAULT 0, is_verified INTEGER,
          PRIMARY KEY(thread_id, user_id),
          FOREIGN KEY(thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
        );
        CREATE INDEX participants_username ON participants(username);
        CREATE TABLE messages (
          thread_id TEXT NOT NULL, message_id TEXT NOT NULL, transport_message_id TEXT,
          sender_id TEXT, direction TEXT, item_type TEXT NOT NULL, text TEXT, sent_at TEXT,
          collected_at TEXT NOT NULL, reply_to_message_id TEXT,
          disappearing INTEGER NOT NULL DEFAULT 0, unsupported INTEGER NOT NULL DEFAULT 0,
          deleted_at TEXT, fingerprint TEXT,
          PRIMARY KEY(thread_id, message_id),
          FOREIGN KEY(thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
        );
        CREATE INDEX messages_thread_time ON messages(thread_id, sent_at DESC, message_id DESC);
        CREATE TABLE attachments (
          thread_id TEXT NOT NULL, message_id TEXT NOT NULL, attachment_index INTEGER NOT NULL,
          type TEXT, source_url TEXT, local_path TEXT, content_type TEXT, size_bytes INTEGER,
          sha256 TEXT, status TEXT NOT NULL DEFAULT 'pending', error_json TEXT,
          width INTEGER, height INTEGER,
          PRIMARY KEY(thread_id, message_id, attachment_index),
          FOREIGN KEY(thread_id, message_id) REFERENCES messages(thread_id, message_id) ON DELETE CASCADE
        );
        CREATE INDEX attachments_sha256 ON attachments(sha256);
        CREATE TABLE reactions (
          thread_id TEXT NOT NULL, message_id TEXT NOT NULL, sender_id TEXT NOT NULL,
          emoji TEXT NOT NULL, reacted_at TEXT,
          PRIMARY KEY(thread_id, message_id, sender_id, emoji),
          FOREIGN KEY(thread_id, message_id) REFERENCES messages(thread_id, message_id) ON DELETE CASCADE
        );
        CREATE TABLE receipts (
          thread_id TEXT NOT NULL, participant_id TEXT NOT NULL, watermark_timestamp TEXT,
          updated_at TEXT NOT NULL, PRIMARY KEY(thread_id, participant_id),
          FOREIGN KEY(thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
        );
        CREATE TABLE sync_state (
          account_id TEXT NOT NULL, folder TEXT NOT NULL, cursor TEXT,
          seeded INTEGER NOT NULL DEFAULT 0, last_success_at TEXT, last_error_json TEXT,
          consecutive_failures INTEGER NOT NULL DEFAULT 0, next_poll_at TEXT,
          PRIMARY KEY(account_id, folder)
        );
        CREATE TABLE events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL,
          thread_id TEXT, message_id TEXT, dedupe_key TEXT NOT NULL UNIQUE,
          payload_json TEXT NOT NULL, occurred_at TEXT, discovered_at TEXT NOT NULL,
          acknowledged_at TEXT
        );
        CREATE INDEX events_pending ON events(acknowledged_at, event_id);
        CREATE TABLE mutation_audit (
          client_request_id TEXT PRIMARY KEY, operation TEXT NOT NULL, status TEXT NOT NULL,
          result_json TEXT, error_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE messages_fts USING fts5(
          thread_id UNINDEXED, message_id UNINDEXED, text, sender_username, thread_title,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        PRAGMA user_version = 1;
      `);
    }
  }

  #prepare() {
    this.upsertThreadTransaction = this.db.transaction((history, options) => {
      const thread = history?.thread || history;
      const threadId = identifier(thread?.thread_id ?? thread?.threadId);
      if (!threadId) throw new Error('thread_id is required.');
      const timestamp = this.now();
      const previous = this.db.prepare('SELECT folder, pending, unread_count FROM threads WHERE thread_id = ?').get(threadId);
      this.db.prepare(`
        INSERT INTO threads (
          thread_id, account_id, title, target_username, is_group, folder, pending,
          unread_count, marked_unread, last_activity_at, last_synced_at, oldest_cursor,
          newest_cursor, has_older, has_newer, raw_state_json
        ) VALUES (
          @thread_id, @account_id, @title, @target_username, @is_group, @folder, @pending,
          @unread_count, @marked_unread, @last_activity_at, @last_synced_at, @oldest_cursor,
          @newest_cursor, @has_older, @has_newer, @raw_state_json
        ) ON CONFLICT(thread_id) DO UPDATE SET
          account_id = COALESCE(excluded.account_id, threads.account_id),
          title = excluded.title, target_username = excluded.target_username,
          is_group = excluded.is_group, folder = excluded.folder, pending = excluded.pending,
          unread_count = excluded.unread_count, marked_unread = excluded.marked_unread,
          last_activity_at = COALESCE(excluded.last_activity_at, threads.last_activity_at),
          last_synced_at = excluded.last_synced_at,
          oldest_cursor = COALESCE(excluded.oldest_cursor, threads.oldest_cursor),
          newest_cursor = COALESCE(excluded.newest_cursor, threads.newest_cursor),
          has_older = excluded.has_older, has_newer = excluded.has_newer,
          raw_state_json = excluded.raw_state_json
      `).run({
        thread_id: threadId,
        account_id: identifier(options.accountId ?? thread.account_id),
        title: thread.title ?? null,
        target_username: thread.target_username ?? null,
        is_group: bool(thread.is_group),
        folder: normalizeFolder(options.folder ?? thread.folder),
        pending: bool(thread.pending ?? thread.is_pending),
        unread_count: Math.max(0, Number(thread.unread_count || 0)),
        marked_unread: bool(thread.marked_unread),
        last_activity_at: thread.last_activity_at ?? null,
        last_synced_at: timestamp,
        oldest_cursor: history?.page_info?.oldest_cursor ?? thread.oldest_cursor ?? null,
        newest_cursor: history?.page_info?.newest_cursor ?? thread.newest_cursor ?? null,
        has_older: bool(history?.page_info?.has_older ?? thread.has_older),
        has_newer: bool(history?.page_info?.has_newer ?? thread.has_newer),
        raw_state_json: json(thread.raw_state ?? options.rawState),
      });

      if (Array.isArray(thread.participants)) {
        this.db.prepare('DELETE FROM participants WHERE thread_id = ?').run(threadId);
        const insert = this.db.prepare(`INSERT INTO participants
          (thread_id, user_id, username, full_name, profile_image_url, is_viewer, is_verified)
          VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const participant of thread.participants) {
          const userId = identifier(participant.platform_id ?? participant.user_id ?? participant.id ?? participant.username);
          if (!userId) continue;
          insert.run(threadId, userId, participant.username ?? null, participant.full_name ?? null,
            participant.profile_image_url ?? null, bool(participant.is_viewer),
            participant.is_verified === null || participant.is_verified === undefined ? null : bool(participant.is_verified));
        }
      }

      const insertedMessages = [];
      for (const message of history?.messages || []) {
        const messageId = identifier(message.message_id ?? message.platform_id);
        if (!messageId) continue;
        const exists = this.db.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND message_id = ?').get(threadId, messageId);
        const senderId = identifier(message.sender?.platform_id ?? message.sender_id);
        this.db.prepare(`INSERT INTO messages
          (thread_id, message_id, transport_message_id, sender_id, direction, item_type, text,
           sent_at, collected_at, reply_to_message_id, disappearing, unsupported, deleted_at, fingerprint)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(thread_id, message_id) DO UPDATE SET
            transport_message_id=excluded.transport_message_id, sender_id=excluded.sender_id,
            direction=excluded.direction, item_type=excluded.item_type, text=excluded.text,
            sent_at=excluded.sent_at, collected_at=excluded.collected_at,
            reply_to_message_id=excluded.reply_to_message_id, disappearing=excluded.disappearing,
            unsupported=excluded.unsupported, deleted_at=excluded.deleted_at, fingerprint=excluded.fingerprint
        `).run(threadId, messageId, identifier(message.transport_message_id), senderId,
          message.direction ?? null, message.item_type || 'unknown', message.text ?? null,
          message.sent_at ?? null, message.collected_at || timestamp,
          identifier(message.reply_to_message_id), bool(message.disappearing), bool(message.unsupported),
          message.deleted_at ?? null, message.extraction?.fingerprint ?? message.fingerprint ?? null);

        if (!exists) insertedMessages.push(messageId);
        this.db.prepare('DELETE FROM messages_fts WHERE thread_id = ? AND message_id = ?').run(threadId, messageId);
        this.db.prepare('INSERT INTO messages_fts (thread_id, message_id, text, sender_username, thread_title) VALUES (?, ?, ?, ?, ?)')
          .run(threadId, messageId, message.text ?? '', message.sender?.username ?? '', thread.title ?? '');

        if (Array.isArray(message.attachments)) {
          const current = new Map(this.db.prepare(
            'SELECT attachment_index, local_path, content_type, size_bytes, sha256, status, error_json FROM attachments WHERE thread_id = ? AND message_id = ?',
          ).all(threadId, messageId).map((row) => [row.attachment_index, row]));
          this.db.prepare('DELETE FROM attachments WHERE thread_id = ? AND message_id = ?').run(threadId, messageId);
          const insertAttachment = this.db.prepare(`INSERT INTO attachments
            (thread_id, message_id, attachment_index, type, source_url, local_path, content_type,
             size_bytes, sha256, status, error_json, width, height)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
          message.attachments.forEach((attachment, index) => {
            const kept = current.get(index) || {};
            insertAttachment.run(threadId, messageId, index, attachment.type ?? null,
              attachment.source_url ?? null, attachment.local_path ?? kept.local_path ?? null,
              attachment.content_type ?? kept.content_type ?? null,
              attachment.size_bytes ?? kept.size_bytes ?? null, attachment.sha256 ?? kept.sha256 ?? null,
              attachment.status ?? kept.status ?? 'pending', json(attachment.error) ?? kept.error_json ?? null,
              attachment.width ?? null, attachment.height ?? null);
          });
        }

        if (Array.isArray(message.reactions)) {
          this.db.prepare('DELETE FROM reactions WHERE thread_id = ? AND message_id = ?').run(threadId, messageId);
          const insertReaction = this.db.prepare(`INSERT OR REPLACE INTO reactions
            (thread_id, message_id, sender_id, emoji, reacted_at) VALUES (?, ?, ?, ?, ?)`);
          for (const reaction of message.reactions) {
            const reactionSender = identifier(reaction.sender_id ?? reaction.user_id ?? 'unknown');
            if (reaction.emoji) insertReaction.run(threadId, messageId, reactionSender, reaction.emoji, reaction.reacted_at ?? null);
          }
        }
      }

      if (Array.isArray(history?.receipts)) {
        const receipt = this.db.prepare(`INSERT INTO receipts
          (thread_id, participant_id, watermark_timestamp, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(thread_id, participant_id) DO UPDATE SET
            watermark_timestamp=excluded.watermark_timestamp, updated_at=excluded.updated_at`);
        for (const value of history.receipts) {
          const participantId = identifier(value.participant_id ?? value.user_id);
          if (participantId) receipt.run(threadId, participantId, value.watermark_timestamp ?? value.timestamp ?? null, timestamp);
        }
      }

      if (options.emitEvents) {
        for (const messageId of insertedMessages) {
          const message = (history.messages || []).find((entry) => identifier(entry.message_id ?? entry.platform_id) === messageId);
          const eventType = message?.deleted_at ? 'message_unsent' : 'message_new';
          this.enqueueEvent({ eventType, threadId, messageId,
            dedupeKey: `${eventType}:${threadId}:${messageId}`,
            payload: { thread_id: threadId, message_id: messageId, message },
            occurredAt: message?.sent_at ?? message?.deleted_at ?? timestamp });
        }
        const next = { folder: normalizeFolder(options.folder ?? thread.folder), pending: bool(thread.pending ?? thread.is_pending) };
        for (const [key, eventType] of [['folder', 'conversation_folder_changed'], ['pending', 'message_request_changed']]) {
          if (previous && previous[key] !== next[key]) {
            this.enqueueEvent({ eventType, threadId, dedupeKey: `${eventType}:${threadId}:${timestamp}:${next[key]}`,
              payload: { thread_id: threadId, previous: previous[key], current: next[key] }, occurredAt: timestamp });
          }
        }
      }
      return { thread_id: threadId, inserted_messages: insertedMessages.length, events_enabled: Boolean(options.emitEvents) };
    });
  }

  upsertAccount(account) {
    const accountId = identifier(account?.account_id ?? account?.platform_id ?? account?.id);
    if (!accountId) throw new Error('account_id is required.');
    this.db.prepare(`INSERT INTO accounts (account_id, username, full_name, profile_image_url, synced_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET username=excluded.username,
      full_name=excluded.full_name, profile_image_url=excluded.profile_image_url, synced_at=excluded.synced_at`)
      .run(accountId, account.username ?? null, account.full_name ?? null, account.profile_image_url ?? null, this.now());
    return this.db.prepare('SELECT * FROM accounts WHERE account_id = ?').get(accountId);
  }

  upsertConversation(history, options = {}) {
    return this.upsertThreadTransaction(history, options);
  }

  updateAttachment({ threadId, messageId, attachmentIndex = 0, ...changes }) {
    const allowed = new Map([
      ['localPath', 'local_path'], ['contentType', 'content_type'], ['sizeBytes', 'size_bytes'],
      ['sha256', 'sha256'], ['status', 'status'], ['error', 'error_json'],
    ]);
    const values = [];
    const setters = [];
    for (const [key, column] of allowed) {
      if (!(key in changes)) continue;
      setters.push(`${column} = ?`);
      values.push(key === 'error' ? json(changes[key]) : changes[key]);
    }
    if (!setters.length) return false;
    const result = this.db.prepare(`UPDATE attachments SET ${setters.join(', ')} WHERE thread_id = ? AND message_id = ? AND attachment_index = ?`)
      .run(...values, String(threadId), String(messageId), attachmentIndex);
    return result.changes === 1;
  }

  listConversations({ folder, unread, group, pending, participant, before, after, limit = 50, offset = 0 } = {}) {
    const where = [];
    const values = [];
    if (folder) { where.push('t.folder = ?'); values.push(normalizeFolder(folder)); }
    if (unread === true) where.push('(t.unread_count > 0 OR t.marked_unread = 1)');
    if (unread === false) where.push('(t.unread_count = 0 AND t.marked_unread = 0)');
    if (group !== undefined) { where.push('t.is_group = ?'); values.push(bool(group)); }
    if (pending !== undefined) { where.push('t.pending = ?'); values.push(bool(pending)); }
    if (before) { where.push('t.last_activity_at < ?'); values.push(before); }
    if (after) { where.push('t.last_activity_at >= ?'); values.push(after); }
    if (participant) {
      where.push('EXISTS (SELECT 1 FROM participants p WHERE p.thread_id = t.thread_id AND lower(p.username) = lower(?))');
      values.push(String(participant).replace(/^@/, ''));
    }
    const bounded = clampInt(limit, 1, 200, 50);
    const rows = this.db.prepare(`SELECT t.*,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id) AS message_count
      FROM threads t ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY COALESCE(t.last_activity_at, t.last_synced_at) DESC, t.thread_id
      LIMIT ? OFFSET ?`).all(...values, bounded + 1, Math.max(0, Number(offset) || 0));
    const hasMore = rows.length > bounded;
    return { conversations: rows.slice(0, bounded).map((row) => this.#threadRow(row)), has_more: hasMore,
      next_offset: hasMore ? Math.max(0, Number(offset) || 0) + bounded : null };
  }

  getConversation(threadId, { limit = 100, before, after } = {}) {
    const thread = this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(String(threadId));
    if (!thread) return null;
    const where = ['m.thread_id = ?'];
    const values = [String(threadId)];
    if (before) { where.push('m.sent_at < ?'); values.push(before); }
    if (after) { where.push('m.sent_at >= ?'); values.push(after); }
    const bounded = clampInt(limit, 1, 1000, 100);
    const rows = this.db.prepare(`SELECT m.*,
      (SELECT username FROM participants p WHERE p.thread_id=m.thread_id AND p.user_id=m.sender_id) sender_username
      FROM messages m WHERE ${where.join(' AND ')} ORDER BY m.sent_at DESC, m.message_id DESC LIMIT ?`)
      .all(...values, bounded + 1);
    const messages = rows.slice(0, bounded).reverse().map((row) => this.#messageRow(row));
    return { thread: this.#threadRow(thread),
      participants: this.db.prepare('SELECT * FROM participants WHERE thread_id = ? ORDER BY is_viewer DESC, username')
        .all(String(threadId)).map((row) => this.#participantRow(row)),
      messages,
      receipts: this.db.prepare('SELECT participant_id, watermark_timestamp, updated_at FROM receipts WHERE thread_id = ?')
        .all(String(threadId)),
      has_older: rows.length > bounded };
  }

  findMessage(messageId, threadId = null) {
    const rows = threadId
      ? this.db.prepare('SELECT * FROM messages WHERE thread_id = ? AND message_id = ?').all(String(threadId), String(messageId))
      : this.db.prepare('SELECT * FROM messages WHERE message_id = ? LIMIT 2').all(String(messageId));
    if (rows.length !== 1) return { message: null, matches: rows.length };
    return { message: this.#messageRow(rows[0]), matches: 1 };
  }

  searchMessages({ query, threadId, folder, sender, before, after, limit = 50, offset = 0 } = {}) {
    const term = String(query || '').trim();
    if (!term) throw new Error('query is required.');
    const where = ['messages_fts MATCH ?'];
    const values = [term];
    if (threadId) { where.push('f.thread_id = ?'); values.push(String(threadId)); }
    if (folder) { where.push('t.folder = ?'); values.push(normalizeFolder(folder)); }
    if (sender) { where.push('lower(f.sender_username) = lower(?)'); values.push(String(sender).replace(/^@/, '')); }
    if (before) { where.push('m.sent_at < ?'); values.push(before); }
    if (after) { where.push('m.sent_at >= ?'); values.push(after); }
    const bounded = clampInt(limit, 1, 200, 50);
    const rows = this.db.prepare(`SELECT m.*, f.sender_username, t.title thread_title, t.folder,
      snippet(messages_fts, 2, '[', ']', '…', 24) snippet, bm25(messages_fts) rank
      FROM messages_fts f JOIN messages m ON m.thread_id=f.thread_id AND m.message_id=f.message_id
      JOIN threads t ON t.thread_id=f.thread_id WHERE ${where.join(' AND ')}
      ORDER BY rank, m.sent_at DESC LIMIT ? OFFSET ?`).all(...values, bounded + 1, Math.max(0, Number(offset) || 0));
    return { matches: rows.slice(0, bounded).map((row) => ({ ...this.#messageRow(row),
      thread_title: row.thread_title, folder: row.folder, snippet: row.snippet, rank: row.rank })),
      has_more: rows.length > bounded,
      next_offset: rows.length > bounded ? Math.max(0, Number(offset) || 0) + bounded : null };
  }

  getSyncState(accountId, folder) {
    const row = this.db.prepare('SELECT * FROM sync_state WHERE account_id = ? AND folder = ?')
      .get(String(accountId), normalizeFolder(folder));
    return row ? { ...row, seeded: Boolean(row.seeded), last_error: parseJson(row.last_error_json) } : null;
  }

  setSyncState({ accountId, folder, cursor = null, seeded = false, lastSuccessAt = null, lastError = null,
    consecutiveFailures = 0, nextPollAt = null }) {
    this.db.prepare(`INSERT INTO sync_state
      (account_id, folder, cursor, seeded, last_success_at, last_error_json, consecutive_failures, next_poll_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, folder) DO UPDATE SET cursor=excluded.cursor,
      seeded=excluded.seeded, last_success_at=excluded.last_success_at, last_error_json=excluded.last_error_json,
      consecutive_failures=excluded.consecutive_failures, next_poll_at=excluded.next_poll_at`)
      .run(String(accountId), normalizeFolder(folder), cursor, bool(seeded), lastSuccessAt, json(lastError), consecutiveFailures, nextPollAt);
    return this.getSyncState(accountId, folder);
  }

  enqueueEvent({ eventType, threadId = null, messageId = null, dedupeKey, payload = {}, occurredAt = null }) {
    const result = this.db.prepare(`INSERT OR IGNORE INTO events
      (event_type, thread_id, message_id, dedupe_key, payload_json, occurred_at, discovered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(eventType, identifier(threadId), identifier(messageId), String(dedupeKey), json(payload, {}), occurredAt, this.now());
    return { inserted: result.changes === 1, event_id: result.changes === 1 ? Number(result.lastInsertRowid) : null };
  }

  listEvents({ acknowledged = false, afterEventId = 0, limit = 100 } = {}) {
    const bounded = clampInt(limit, 1, 500, 100);
    const condition = acknowledged === null ? '' : `AND acknowledged_at IS ${acknowledged ? 'NOT ' : ''}NULL`;
    return this.db.prepare(`SELECT * FROM events WHERE event_id > ? ${condition} ORDER BY event_id LIMIT ?`)
      .all(Math.max(0, Number(afterEventId) || 0), bounded).map((row) => ({
        event_id: row.event_id, event_type: row.event_type, thread_id: row.thread_id,
        message_id: row.message_id, payload: parseJson(row.payload_json, {}), occurred_at: row.occurred_at,
        discovered_at: row.discovered_at, acknowledged_at: row.acknowledged_at,
      }));
  }

  acknowledgeEvents({ eventIds, throughEventId } = {}) {
    const timestamp = this.now();
    let result = { changes: 0 };
    if (Array.isArray(eventIds) && eventIds.length) {
      const ids = [...new Set(eventIds.map(Number).filter((value) => Number.isInteger(value) && value > 0))];
      if (ids.length) result = this.db.prepare(`UPDATE events SET acknowledged_at = COALESCE(acknowledged_at, ?)
        WHERE event_id IN (${placeholders(ids)})`).run(timestamp, ...ids);
    } else if (throughEventId) {
      result = this.db.prepare('UPDATE events SET acknowledged_at = COALESCE(acknowledged_at, ?) WHERE event_id <= ?')
        .run(timestamp, Number(throughEventId));
    }
    return { acknowledged: result.changes, acknowledged_at: timestamp };
  }

  getMutation(clientRequestId) {
    const row = this.db.prepare('SELECT * FROM mutation_audit WHERE client_request_id = ?').get(String(clientRequestId));
    return row ? { client_request_id: row.client_request_id, operation: row.operation, status: row.status,
      result: parseJson(row.result_json), error: parseJson(row.error_json), created_at: row.created_at, updated_at: row.updated_at } : null;
  }

  beginMutation(clientRequestId, operation) {
    const timestamp = this.now();
    const result = this.db.prepare(`INSERT OR IGNORE INTO mutation_audit
      (client_request_id, operation, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)`)
      .run(String(clientRequestId), operation, timestamp, timestamp);
    return { inserted: result.changes === 1, mutation: this.getMutation(clientRequestId) };
  }

  completeMutation(clientRequestId, { status, result = null, error = null }) {
    this.db.prepare(`UPDATE mutation_audit SET status=?, result_json=?, error_json=?, updated_at=? WHERE client_request_id=?`)
      .run(status, json(result), json(error), this.now(), String(clientRequestId));
    return this.getMutation(clientRequestId);
  }

  purge({ threadId, before, includeMedia = true } = {}) {
    if (!threadId && !before) throw new Error('purge requires threadId or before.');
    const media = [];
    const transaction = this.db.transaction(() => {
      const where = [];
      const values = [];
      if (threadId) { where.push('m.thread_id = ?'); values.push(String(threadId)); }
      if (before) { where.push('m.sent_at < ?'); values.push(before); }
      const condition = where.join(' AND ');
      media.push(...this.db.prepare(`SELECT local_path FROM attachments a JOIN messages m
        ON m.thread_id=a.thread_id AND m.message_id=a.message_id WHERE ${condition} AND local_path IS NOT NULL`)
        .all(...values).map((row) => row.local_path));
      this.db.prepare(`DELETE FROM messages_fts WHERE (thread_id, message_id) IN
        (SELECT m.thread_id, m.message_id FROM messages m WHERE ${condition})`).run(...values);
      const removed = this.db.prepare(`DELETE FROM messages AS m WHERE ${condition}`).run(...values).changes;
      let removedThreads = 0;
      if (threadId && !before) removedThreads = this.db.prepare('DELETE FROM threads WHERE thread_id = ?').run(String(threadId)).changes;
      return { removed_messages: removed, removed_threads: removedThreads };
    });
    const result = transaction();
    let removedMedia = 0;
    if (includeMedia) {
      for (const localPath of [...new Set(media)]) {
        if (!localPath) continue;
        const references = this.db.prepare('SELECT COUNT(*) count FROM attachments WHERE local_path = ?').get(localPath).count;
        const resolved = path.resolve(this.rootDir, localPath);
        const inMediaDir = resolved === this.mediaDir || resolved.startsWith(`${this.mediaDir}${path.sep}`);
        if (references === 0 && inMediaDir && fs.existsSync(resolved)) {
          fs.unlinkSync(resolved);
          removedMedia += 1;
        }
      }
    }
    return { ...result, removed_media_files: removedMedia };
  }

  integrityCheck() {
    return { integrity: this.db.pragma('integrity_check', { simple: true }), foreign_keys: this.db.pragma('foreign_key_check') };
  }

  close() {
    if (this.db?.open) this.db.close();
  }

  #participantRow(row) {
    return { platform_id: row.user_id, username: row.username, full_name: row.full_name,
      profile_image_url: row.profile_image_url, is_viewer: Boolean(row.is_viewer),
      is_verified: row.is_verified === null ? null : Boolean(row.is_verified) };
  }

  #threadRow(row) {
    return { thread_id: row.thread_id, account_id: row.account_id, title: row.title,
      target_username: row.target_username, is_group: Boolean(row.is_group), folder: row.folder,
      pending: Boolean(row.pending), unread_count: row.unread_count, marked_unread: Boolean(row.marked_unread),
      last_activity_at: row.last_activity_at, last_synced_at: row.last_synced_at,
      oldest_cursor: row.oldest_cursor, newest_cursor: row.newest_cursor,
      has_older: Boolean(row.has_older), has_newer: Boolean(row.has_newer), message_count: row.message_count };
  }

  #messageRow(row) {
    const attachments = this.db.prepare('SELECT * FROM attachments WHERE thread_id=? AND message_id=? ORDER BY attachment_index')
      .all(row.thread_id, row.message_id).map((entry) => ({ attachment_index: entry.attachment_index,
        type: entry.type, source_url: entry.source_url, local_path: entry.local_path, content_type: entry.content_type,
        size_bytes: entry.size_bytes, sha256: entry.sha256, status: entry.status,
        error: parseJson(entry.error_json), width: entry.width, height: entry.height }));
    const reactions = this.db.prepare('SELECT sender_id, emoji, reacted_at FROM reactions WHERE thread_id=? AND message_id=?')
      .all(row.thread_id, row.message_id);
    return { message_id: row.message_id, transport_message_id: row.transport_message_id, thread_id: row.thread_id,
      sender_id: row.sender_id, sender_username: row.sender_username ?? null, direction: row.direction,
      item_type: row.item_type, text: row.text, sent_at: row.sent_at, collected_at: row.collected_at,
      reply_to_message_id: row.reply_to_message_id, disappearing: Boolean(row.disappearing),
      unsupported: Boolean(row.unsupported), deleted_at: row.deleted_at, fingerprint: row.fingerprint,
      attachments, reactions };
  }
}

export { DATABASE_VERSION, normalizeFolder };
