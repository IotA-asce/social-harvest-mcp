import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { InboxDatabase } from '../src/core/inbox-database.js';
import { MediaDownloader } from '../src/core/media-downloader.js';
import { normalizeInboxThread } from '../src/instagram/direct-adapters.js';
import { syncInstagramInbox } from '../src/instagram/inbox-sync.js';
import { downloadInboxMessageMedia } from '../src/instagram/media.js';

const fixture = JSON.parse(fs.readFileSync(
  new URL('./fixtures/instagram-inbox-folders.json', import.meta.url),
  'utf8',
));

function requestHarness() {
  const calls = [];
  const extraMessages = new Map();
  let primaryReceipt = 1785232800000000;
  return {
    calls,
    add(folder, message) { extraMessages.set(folder, message); },
    advanceReceipt(value) { primaryReceipt = value; },
    async request(requestPath, params) {
      calls.push({ path: requestPath, params });
      if (/\/threads\//.test(requestPath)) {
        const threadId = decodeURIComponent(requestPath.split('/').filter(Boolean).at(-1));
        const folder = Object.entries(fixture.folders).find(([, thread]) => thread.thread_id === threadId)?.[0];
        const thread = structuredClone(fixture.folders[folder]);
        if (extraMessages.has(folder)) thread.items.unshift(extraMessages.get(folder));
        if (folder === 'primary') thread.last_seen_at = { 'user-1': { timestamp: primaryReceipt } };
        return { status: 'ok', thread };
      }
      const folder = ({ 0: 'primary', 1: 'general', 2: 'requests', 3: 'system', 4: 'system' })[params.folder];
      return { status: 'ok', viewer: fixture.viewer,
        inbox: {
          threads: [structuredClone(fixture.folders[folder])], has_older: false,
          oldest_cursor: `${folder}-cursor`,
        } };
    },
  };
}

test('normalizes groups, requests, receipts, tombstones, and unknown item types', () => {
  const raw = structuredClone(fixture.folders.general);
  raw.last_seen_at = { 'user-2': { timestamp: 1785232860000000 } };
  raw.items.push({ item_id: 'gone', user_id: 'user-2', timestamp: 1785232000000000,
    item_type: 'placeholder', is_unsent: true });
  const history = normalizeInboxThread(raw, { viewer: fixture.viewer, folder: 'requests' });
  assert.equal(history.thread.is_group, true);
  assert.equal(history.thread.pending, true);
  assert.equal(history.receipts.length, 1);
  assert.equal(history.messages.find((message) => message.message_id === 'gone').deleted_at !== null, true);
  assert.equal(history.messages.find((message) => message.message_id === 'gone').unsupported, true);
});

test('syncs every visible folder, silently seeds once, persists cursors, then emits new-message events', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-sync-'));
  const database = new InboxDatabase({ rootDir });
  const harness = requestHarness();
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });

  const first = await syncInstagramInbox({ inboxDir: rootDir, downloadMedia: false }, {}, {
    database, request: harness.request,
  });
  assert.equal(first.threads_synced, 4);
  assert.equal(first.pending_events, 0);
  assert.equal(database.listConversations({}).conversations.length, 4);
  assert.equal(database.listConversations({ folder: 'requests', pending: true }).conversations.length, 1);
  assert.equal(database.listConversations({ group: true }).conversations.length, 1);
  assert.equal(database.getSyncState('viewer-1', 'general').cursor, 'general-cursor');

  harness.add('primary', { item_id: 'primary-2', user_id: 'user-1', timestamp: 1785233100000000,
    item_type: 'text', text: 'A later hello' });
  harness.advanceReceipt(1785233100000000);
  const second = await syncInstagramInbox({ inboxDir: rootDir, downloadMedia: false }, {}, {
    database, request: harness.request,
  });
  assert.equal(second.pending_events, 2);
  assert.deepEqual(database.listEvents({}).map((event) => event.event_type).sort(), ['message_new', 'seen_state_changed']);

  harness.calls.length = 0;
  await syncInstagramInbox({ inboxDir: rootDir, downloadMedia: false, resumeFromCursor: true }, {}, {
    database, request: harness.request,
  });
  assert.equal(harness.calls.find((call) => call.params.folder === 1).params.cursor, 'general-cursor');
  assert.equal(harness.calls.find((call) => call.params.folder === 3).params.cursor, 'system-cursor');
});

test('stores inbox media by content hash with owner-only permissions', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-media-'));
  const database = new InboxDatabase({ rootDir });
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const body = Buffer.from('same image bytes');
  const downloader = new MediaDownloader({ rootDir, retries: 0, fetchImpl: async () => new Response(body, {
    status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(body.length) },
  }) });
  const history = normalizeInboxThread(fixture.folders.primary, { viewer: fixture.viewer, folder: 'primary' });
  history.messages[0].attachments = [{ type: 'image', source_url: 'https://cdn.test/image.jpg' }];
  database.upsertAccount({ account_id: 'viewer-1' });
  database.upsertConversation(history, { accountId: 'viewer-1' });
  await downloadInboxMessageMedia(history.messages[0], { downloader, database, threadId: history.thread.thread_id });

  const attachment = database.getConversation(history.thread.thread_id).messages[0].attachments[0];
  assert.match(attachment.local_path, /^media\/[a-f0-9]{2}\/[a-f0-9]{64}\.jpg$/);
  assert.equal(attachment.status, 'downloaded');
  assert.equal(fs.statSync(path.join(rootDir, attachment.local_path)).mode & 0o777, 0o600);
});
