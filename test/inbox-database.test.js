import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DATABASE_VERSION, InboxDatabase } from '../src/core/inbox-database.js';

function fixture(rootDir, now = () => '2026-07-28T10:00:00.000Z') {
  const database = new InboxDatabase({ rootDir, now });
  database.upsertAccount({ account_id: 'viewer-1', username: 'owner' });
  return database;
}

function history(threadId = 'thread-1', messageId = 'message-1', overrides = {}) {
  return {
    thread: {
      thread_id: threadId,
      title: overrides.title || 'Weekend plans',
      target_username: 'maddy',
      is_group: overrides.isGroup ?? false,
      folder: overrides.folder || 'main',
      pending: overrides.pending ?? false,
      unread_count: overrides.unreadCount ?? 2,
      last_activity_at: overrides.sentAt || '2026-07-28T09:00:00.000Z',
      participants: [
        { platform_id: 'viewer-1', username: 'owner', is_viewer: true },
        { platform_id: 'user-2', username: 'maddy', full_name: 'Maddy May', is_verified: false },
      ],
    },
    messages: [{
      message_id: messageId,
      sender: { platform_id: 'user-2', username: 'maddy' },
      direction: 'incoming',
      item_type: 'text',
      text: overrides.text || 'Coffee by the lake tomorrow?',
      sent_at: overrides.sentAt || '2026-07-28T09:00:00.000Z',
      collected_at: '2026-07-28T10:00:00.000Z',
      attachments: overrides.attachments || [{ type: 'image', source_url: 'https://cdn.example/photo.jpg' }],
      reactions: overrides.reactions || [{ sender_id: 'viewer-1', emoji: '❤️', reacted_at: '2026-07-28T09:01:00.000Z' }],
      extraction: { fingerprint: `fp-${messageId}` },
    }],
    receipts: [{ participant_id: 'viewer-1', watermark_timestamp: '2026-07-28T09:00:00.000Z' }],
    page_info: { has_older: true, oldest_cursor: 'cursor-1' },
  };
}

test('migrates an owner-only WAL database with FTS5 and foreign keys', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-inbox-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const database = fixture(rootDir);
  t.after(() => database.close());

  assert.equal(database.db.pragma('user_version', { simple: true }), DATABASE_VERSION);
  assert.equal(database.db.pragma('journal_mode', { simple: true }), 'wal');
  assert.equal(database.db.pragma('foreign_keys', { simple: true }), 1);
  assert.equal(fs.statSync(rootDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(database.databaseFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(database.mediaDir).mode & 0o777, 0o700);
  assert.deepEqual(database.integrityCheck(), { integrity: 'ok', foreign_keys: [] });
});

test('transactionally upserts conversations, normalized children, cursors, and searchable text', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-inbox-'));
  const database = fixture(rootDir);
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });

  assert.deepEqual(database.upsertConversation(history(), { accountId: 'viewer-1' }), {
    thread_id: 'thread-1', inserted_messages: 1, events_enabled: false,
  });
  assert.equal(database.upsertConversation(history(), { accountId: 'viewer-1' }).inserted_messages, 0);

  const listed = database.listConversations({ folder: 'primary', unread: true, participant: '@maddy' });
  assert.equal(listed.conversations.length, 1);
  assert.equal(listed.conversations[0].message_count, 1);
  const conversation = database.getConversation('thread-1');
  assert.equal(conversation.participants.length, 2);
  assert.equal(conversation.messages[0].attachments[0].status, 'pending');
  assert.equal(conversation.messages[0].reactions[0].emoji, '❤️');
  assert.equal(conversation.thread.oldest_cursor, 'cursor-1');

  const found = database.searchMessages({ query: '"coffee by the lake"', folder: 'main', sender: 'maddy' });
  assert.equal(found.matches.length, 1);
  assert.match(found.matches[0].snippet, /Coffee/i);

  database.setSyncState({ accountId: 'viewer-1', folder: 'main', cursor: 'next-1', seeded: true,
    lastSuccessAt: '2026-07-28T10:00:00.000Z' });
  assert.equal(database.getSyncState('viewer-1', 'primary').cursor, 'next-1');
  assert.equal(database.getSyncState('viewer-1', 'primary').seeded, true);
});

test('deduplicates events and mutation request IDs durably', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-inbox-'));
  const database = fixture(rootDir);
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });

  database.upsertConversation(history(), { accountId: 'viewer-1', emitEvents: true });
  database.upsertConversation(history(), { accountId: 'viewer-1', emitEvents: true });
  assert.equal(database.listEvents({}).length, 1);
  const eventId = database.listEvents({})[0].event_id;
  assert.equal(database.acknowledgeEvents({ eventIds: [eventId, eventId] }).acknowledged, 1);
  assert.equal(database.listEvents({}).length, 0);
  assert.equal(database.listEvents({ acknowledged: true }).length, 1);

  assert.equal(database.beginMutation('request-1', 'reaction').inserted, true);
  assert.equal(database.beginMutation('request-1', 'reaction').inserted, false);
  database.completeMutation('request-1', { status: 'submitted', result: { ok: true } });
  assert.deepEqual(database.getMutation('request-1').result, { ok: true });
});

test('purges scoped records and garbage-collects only unreferenced inbox media', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-inbox-'));
  const database = fixture(rootDir);
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const mediaFile = path.join(database.mediaDir, 'shared.jpg');
  fs.writeFileSync(mediaFile, 'shared');
  const attachment = { type: 'image', source_url: 'https://cdn.example/shared.jpg',
    local_path: path.relative(rootDir, mediaFile), status: 'downloaded', sha256: 'same' };
  database.upsertConversation(history('thread-1', 'message-1', { attachments: [attachment] }), { accountId: 'viewer-1' });
  database.upsertConversation(history('thread-2', 'message-2', { attachments: [attachment] }), { accountId: 'viewer-1' });

  assert.equal(database.purge({ threadId: 'thread-1' }).removed_media_files, 0);
  assert.equal(fs.existsSync(mediaFile), true);
  assert.equal(database.purge({ threadId: 'thread-2' }).removed_media_files, 1);
  assert.equal(fs.existsSync(mediaFile), false);
  assert.equal(database.searchMessages({ query: 'coffee' }).matches.length, 0);
});
