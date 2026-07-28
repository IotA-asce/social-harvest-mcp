import path from 'node:path';

import { InboxDatabase, normalizeFolder } from '../core/inbox-database.js';
import { MediaDownloader } from '../core/media-downloader.js';
import { asError, clampInt, nowIso } from '../core/utils.js';
import { createInstagramDirectRequest } from './direct.js';
import { normalizeInboxThread } from './direct-adapters.js';
import { downloadInboxMessageMedia } from './media.js';
import { instagramSessionManager } from './session-manager.js';

const FOLDER_ENDPOINTS = {
  primary: [{ path: '/api/v1/direct_v2/inbox/', params: { folder: 0 } }],
  general: [{ path: '/api/v1/direct_v2/inbox/', params: { folder: 1 } }],
  requests: [{ path: '/api/v1/direct_v2/inbox/', params: { folder: 2 } }],
  system: [
    { path: '/api/v1/direct_v2/inbox/', params: { folder: 3 } },
    { path: '/api/v1/direct_v2/inbox/', params: { folder: 4 } },
  ],
};

export class InboxSyncError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InboxSyncError';
    this.code = code;
    this.details = details;
  }
}

export function normalizeInboxFolders(values) {
  const folders = values === undefined ? Object.keys(FOLDER_ENDPOINTS) : values;
  if (!Array.isArray(folders) || folders.length === 0) {
    throw new InboxSyncError('invalid_inbox_folders', 'At least one inbox folder is required.');
  }
  return [...new Set(folders.map(normalizeFolder))].map((folder) => {
    if (!FOLDER_ENDPOINTS[folder]) throw new InboxSyncError('invalid_inbox_folder', `Unsupported inbox folder: ${folder}`);
    return folder;
  });
}

export function normalizeInboxSyncOptions(input = {}) {
  return {
    inboxDir: path.resolve(input.inboxDir || './inbox-data'),
    profileDir: path.resolve(input.profileDir || './.playwright-profile/instagram'),
    headless: input.headless !== false,
    folders: normalizeInboxFolders(input.folders),
    maxInboxPages: clampInt(input.maxInboxPages, 1, 100, 10),
    maxThreads: clampInt(input.maxThreads, 1, 5000, 500),
    maxMessagePages: clampInt(input.maxMessagePages, 1, 200, 10),
    pageSize: clampInt(input.pageSize, 1, 100, 50),
    downloadMedia: input.downloadMedia !== false,
    mediaConcurrency: clampInt(input.mediaConcurrency, 1, 16, 4),
    mediaRetries: clampInt(input.mediaRetries, 0, 5, 2),
    maxMediaBytes: clampInt(input.maxMediaBytes, 1024 * 1024, 2_147_483_647, 500 * 1024 * 1024),
    resumeFromCursor: input.resumeFromCursor === true,
  };
}

function validateBody(body, operation) {
  if (!body || typeof body !== 'object') {
    throw new InboxSyncError('inbox_invalid_response', `Instagram returned an invalid ${operation} response.`);
  }
  if (body.status && body.status !== 'ok') {
    throw new InboxSyncError('inbox_request_failed', `Instagram rejected the ${operation} request.`, { status: body.status });
  }
  return body;
}

function inboxContainer(body) {
  return body.inbox || body.pending_inbox || body;
}

async function fetchThreadHistory(request, rawThread, options, onProgress) {
  const threadId = String(rawThread?.thread_id || '');
  if (!threadId) throw new InboxSyncError('inbox_thread_invalid', 'Instagram returned an inbox thread without an ID.');
  const items = new Map();
  for (const item of rawThread.items || []) {
    const id = item?.item_id ?? item?.message_id;
    if (id !== undefined && id !== null) items.set(String(id), item);
  }
  let detail = { ...rawThread };
  let cursor = null;
  const seenCursors = new Set();
  let pages = 0;
  for (let page = 0; page < options.maxMessagePages; page += 1) {
    const body = validateBody(await request(`/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/`, {
      limit: options.pageSize,
      ...(cursor ? { cursor } : {}),
    }), 'thread history');
    if (!body.thread || !Array.isArray(body.thread.items)) {
      throw new InboxSyncError('inbox_invalid_response', `Instagram returned no message items for thread ${threadId}.`);
    }
    detail = { ...detail, ...body.thread, users: body.thread.users?.length ? body.thread.users : detail.users };
    pages += 1;
    let inserted = 0;
    for (const item of body.thread.items) {
      const id = item?.item_id ?? item?.message_id;
      if (id !== undefined && id !== null && !items.has(String(id))) {
        items.set(String(id), item);
        inserted += 1;
      }
    }
    onProgress?.({ stage: 'inbox_thread', thread_id: threadId, page: pages, messages: items.size });
    const next = body.thread.oldest_cursor;
    if (!body.thread.has_older || !next || seenCursors.has(next) || inserted === 0) break;
    seenCursors.add(next);
    cursor = next;
  }
  return { ...detail, items: [...items.values()] };
}

async function detectChangeEvents(database, before, history, emitEvents) {
  if (!emitEvents || !before) return;
  const beforeMessages = new Map(before.messages.map((message) => [message.message_id, message]));
  for (const message of history.messages) {
    const old = beforeMessages.get(message.message_id);
    if (!old) continue;
    const oldReactions = JSON.stringify(old.reactions.map((value) => [value.sender_id, value.emoji]).sort());
    const newReactions = JSON.stringify(message.reactions.map((value) => [value.sender_id, value.emoji]).sort());
    if (oldReactions !== newReactions) {
      database.enqueueEvent({ eventType: 'message_reaction_changed', threadId: history.thread.thread_id,
        messageId: message.message_id,
        dedupeKey: `message_reaction_changed:${history.thread.thread_id}:${message.message_id}:${newReactions}`,
        payload: { thread_id: history.thread.thread_id, message_id: message.message_id,
          previous: old.reactions, current: message.reactions }, occurredAt: nowIso() });
    }
    if (!old.deleted_at && message.deleted_at) {
      database.enqueueEvent({ eventType: 'message_unsent', threadId: history.thread.thread_id,
        messageId: message.message_id,
        dedupeKey: `message_unsent:${history.thread.thread_id}:${message.message_id}`,
        payload: { thread_id: history.thread.thread_id, message_id: message.message_id },
        occurredAt: message.deleted_at });
    }
  }
  const oldReceipts = new Map((before.receipts || []).map((value) => [value.participant_id, value.watermark_timestamp]));
  for (const receipt of history.receipts || []) {
    const previous = oldReceipts.get(receipt.participant_id) || null;
    if (previous !== null && previous !== receipt.watermark_timestamp) {
      database.enqueueEvent({ eventType: 'seen_state_changed', threadId: history.thread.thread_id,
        dedupeKey: `seen_state_changed:${history.thread.thread_id}:${receipt.participant_id}:${receipt.watermark_timestamp}`,
        payload: { thread_id: history.thread.thread_id, participant_id: receipt.participant_id,
          previous, current: receipt.watermark_timestamp }, occurredAt: nowIso() });
    }
  }
}

export async function syncInstagramInbox(input = {}, hooks = {}, dependencies = {}) {
  const options = normalizeInboxSyncOptions(input);
  const ownsDatabase = !dependencies.database;
  const database = dependencies.database || new InboxDatabase({ rootDir: options.inboxDir });
  const downloader = options.downloadMedia
    ? (dependencies.downloader || new MediaDownloader({ rootDir: database.rootDir,
      fetchImpl: dependencies.fetchImpl || globalThis.fetch, concurrency: options.mediaConcurrency,
      retries: options.mediaRetries, maxBytes: options.maxMediaBytes }))
    : null;
  let lease;
  try {
    let request = dependencies.request;
    if (!request) {
      const manager = dependencies.sessionManager || instagramSessionManager;
      lease = await manager.acquire({ profileDir: options.profileDir, headless: options.headless, purpose: 'inbox-sync' });
      await lease.page.goto('https://www.instagram.com/direct/inbox/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await lease.page.waitForTimeout(1200);
      if (/\/accounts\/login/.test(lease.page.url())) {
        throw new InboxSyncError('instagram_auth_required', 'Instagram authentication is required. Run `npm run login`.');
      }
      request = createInstagramDirectRequest(lease.page);
    }

    const summary = { platform: 'instagram', started_at: nowIso(), folders: {}, threads_synced: 0,
      messages_seen: 0, media: null };
    let accountId = dependencies.accountId || null;
    for (const folder of options.folders) {
      let pages = 0;
      const threads = new Map();
      const initialState = accountId ? database.getSyncState(accountId, folder) : null;
      const cursors = [];
      const sources = FOLDER_ENDPOINTS[folder];
      let resumeCursors = [];
      if (options.resumeFromCursor && initialState?.cursor) {
        if (sources.length === 1) resumeCursors = [initialState.cursor];
        else {
          try { resumeCursors = JSON.parse(initialState.cursor); } catch { resumeCursors = []; }
        }
      }
      for (let sourceIndex = 0; sourceIndex < sources.length && threads.size < options.maxThreads; sourceIndex += 1) {
        const endpoint = sources[sourceIndex];
        let cursor = resumeCursors[sourceIndex] || null;
        let nextCursor = null;
        for (let page = 0; page < options.maxInboxPages && threads.size < options.maxThreads; page += 1) {
          const body = validateBody(await request(endpoint.path, {
            ...endpoint.params,
            limit: options.pageSize,
            thread_message_limit: 1,
            ...(cursor ? { cursor } : {}),
          }), `${folder} inbox`);
          pages += 1;
          const container = inboxContainer(body);
          const viewer = body.viewer || container.viewer || null;
          accountId ||= String(viewer?.pk ?? viewer?.id ?? dependencies.accountId ?? 'instagram-viewer');
          database.upsertAccount({ account_id: accountId, username: viewer?.username,
            full_name: viewer?.full_name, profile_image_url: viewer?.profile_pic_url });
          for (const thread of container.threads || []) {
            if (threads.size >= options.maxThreads) break;
            if (thread?.thread_id) threads.set(String(thread.thread_id), { thread, viewer });
          }
          hooks.onProgress?.({ stage: 'inbox_folder', folder, source: sourceIndex + 1,
            source_count: sources.length, page: pages, threads: threads.size });
          nextCursor = container.oldest_cursor || null;
          if (!container.has_older || !nextCursor || nextCursor === cursor) break;
          cursor = nextCursor;
        }
        cursors.push(nextCursor);
      }

      const state = database.getSyncState(accountId, folder);
      const emitEvents = state?.seeded === true;
      let folderMessages = 0;
      for (const { thread: rawThread, viewer } of threads.values()) {
        const detailed = await fetchThreadHistory(request, rawThread, options, hooks.onProgress);
        const history = normalizeInboxThread(detailed, { viewer, folder });
        const before = database.getConversation(history.thread.thread_id, { limit: 1000 });
        await detectChangeEvents(database, before, history, emitEvents);
        database.upsertConversation(history, { accountId, folder, emitEvents });
        folderMessages += history.messages.length;
        if (downloader) {
          for (const message of history.messages) {
            await downloadInboxMessageMedia(message, { downloader, database, threadId: history.thread.thread_id });
          }
        }
      }
      const persistedCursor = cursors.length === 1 ? cursors[0] : JSON.stringify(cursors);
      database.setSyncState({ accountId, folder, cursor: persistedCursor, seeded: true,
        lastSuccessAt: nowIso(), lastError: null, consecutiveFailures: 0 });
      summary.folders[folder] = { pages, threads: threads.size, messages: folderMessages,
        seeded_before_sync: emitEvents, next_cursor: persistedCursor };
      summary.threads_synced += threads.size;
      summary.messages_seen += folderMessages;
    }
    summary.completed_at = nowIso();
    summary.account_id = accountId;
    summary.media = downloader ? { ...downloader.stats } : { enabled: false };
    summary.pending_events = database.listEvents({ limit: 500 }).length;
    return summary;
  } catch (error) {
    if (error instanceof InboxSyncError) throw error;
    throw new InboxSyncError('inbox_sync_failed', error.message || String(error), { cause: asError(error) });
  } finally {
    await lease?.release().catch(() => {});
    if (ownsDatabase) database.close();
  }
}

export { FOLDER_ENDPOINTS };
