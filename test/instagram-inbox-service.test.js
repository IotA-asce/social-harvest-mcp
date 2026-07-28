import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { InboxDatabase } from '../src/core/inbox-database.js';
import { InstagramInboxService } from '../src/instagram/inbox-service.js';

function seed(database) {
  database.upsertAccount({ account_id: 'viewer' });
  for (let index = 1; index <= 3; index += 1) {
    database.upsertConversation({
      thread: { thread_id: `thread-${index}`, title: index === 3 ? 'Studio group' : `Friend ${index}`,
        is_group: index === 3, folder: index === 2 ? 'general' : 'primary', unread_count: index,
        last_activity_at: `2026-07-2${index}T10:00:00.000Z`, participants: [
          { platform_id: `user-${index}`, username: `friend.${index}` },
        ] },
      messages: [{ message_id: `message-${index}`, sender: { platform_id: `user-${index}`, username: `friend.${index}` },
        item_type: 'text', direction: 'incoming', text: `Searchable project idea ${index}`,
        sent_at: `2026-07-2${index}T10:00:00.000Z`, attachments: [], reactions: [] }],
    }, { accountId: 'viewer' });
  }
}

test('provides bounded filtered conversations, reads, FTS search, event acknowledgement, and confirmed purge', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-service-'));
  const database = new InboxDatabase({ rootDir });
  seed(database);
  const service = new InstagramInboxService({ database });
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });

  assert.equal(service.listConversations({ unread: true, limit: 2 }).conversations.length, 2);
  assert.equal(service.listConversations({ folder: 'general' }).conversations[0].thread_id, 'thread-2');
  assert.equal(service.listConversations({ group: true }).conversations[0].thread_id, 'thread-3');
  assert.equal(service.getConversation('thread-1', { limit: 1 }).messages.length, 1);
  assert.equal(service.searchMessages({ query: '"project idea"', sender: 'friend.2' }).matches.length, 1);
  assert.throws(() => service.getConversation('missing'), (error) => error.code === 'conversation_not_found');

  database.enqueueEvent({ eventType: 'message_new', dedupeKey: 'one', payload: {} });
  const eventId = service.listEvents({}).events[0].event_id;
  assert.equal(service.acknowledgeEvents({ throughEventId: eventId }).acknowledged, 1);
  assert.throws(() => service.purge({ threadId: 'thread-1' }), (error) => error.code === 'purge_confirmation_required');
  assert.equal(service.purge({ threadId: 'thread-1', confirm: true }).removed_threads, 1);
});

test('orchestrates live refresh through the shared database', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-service-'));
  const database = new InboxDatabase({ rootDir });
  let receivedDatabase;
  const service = new InstagramInboxService({ database, sync: async (options, hooks, dependencies) => {
    receivedDatabase = dependencies.database;
    hooks.onProgress?.({ stage: 'fixture' });
    return { completed_at: 'now', root: options.inboxDir };
  } });
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const progress = [];
  const result = await service.sync({}, { onProgress: (value) => progress.push(value) });
  assert.equal(receivedDatabase, database);
  assert.equal(result.root, rootDir);
  assert.deepEqual(progress, [{ stage: 'fixture' }]);
});
