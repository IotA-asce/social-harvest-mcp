import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { InboxDatabase } from '../src/core/inbox-database.js';
import { InstagramInboxActions } from '../src/instagram/inbox-actions.js';

function setup(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-actions-'));
  const database = new InboxDatabase({ rootDir });
  database.upsertAccount({ account_id: 'viewer' });
  database.upsertConversation({ thread: { thread_id: 'group-1', title: 'Group', is_group: true,
    participants: [] }, messages: [{ message_id: 'latest-1', item_type: 'text', text: 'hello',
      sent_at: '2026-07-28T10:00:00.000Z', attachments: [], reactions: [] }] }, { accountId: 'viewer' });
  t.after(() => { database.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  return database;
}

test('submits reaction, unread/read, and request actions against stable IDs', async (t) => {
  const database = setup(t);
  const calls = [];
  const actions = new InstagramInboxActions({ database });
  const dependencies = { mutate: async (route, fields) => calls.push({ route, fields }) };

  await actions.setReaction({ threadId: 'group-1', messageId: 'latest-1', emoji: '🔥' }, dependencies);
  await actions.setReaction({ threadId: 'group-1', messageId: 'latest-1', emoji: null }, dependencies);
  await actions.setConversationState({ threadId: 'group-1', state: 'read' }, dependencies);
  await actions.setConversationState({ threadId: 'group-1', state: 'unread' }, dependencies);
  await actions.handleRequest({ threadId: 'group-1', action: 'accept' }, dependencies);
  await actions.handleRequest({ threadId: 'group-1', action: 'decline' }, dependencies);

  assert.match(calls[0].route, /reactions\/$/);
  assert.equal(calls[0].fields.reaction_status, 'created');
  assert.equal(calls[1].fields.reaction_status, 'deleted');
  assert.match(calls[2].route, /items\/latest-1\/seen\/$/);
  assert.match(calls[3].route, /mark_unread\/$/);
  assert.match(calls[4].route, /approve\/$/);
  assert.match(calls[5].route, /decline\/$/);
});

test('clientRequestId prevents a repeated browser mutation and rejects cross-operation reuse', async (t) => {
  const database = setup(t);
  let mutations = 0;
  const actions = new InstagramInboxActions({ database });
  const input = { threadId: 'group-1', messageId: 'latest-1', emoji: '❤️', clientRequestId: 'request-1' };
  const first = await actions.setReaction(input, { mutate: async () => { mutations += 1; } });
  const second = await actions.setReaction(input, { mutate: async () => { mutations += 1; } });
  assert.equal(mutations, 1);
  assert.equal(first.idempotent_replay, false);
  assert.equal(second.idempotent_replay, true);
  await assert.rejects(actions.handleRequest({ threadId: 'group-1', action: 'accept', clientRequestId: 'request-1' },
    { mutate: async () => {} }), (error) => error.code === 'client_request_id_conflict');
});

test('reaction uses one synchronized text fingerprint and one rendered control', async (t) => {
  const database = setup(t);
  const calls = [];
  const group = { count: async () => 1, hover: async () => calls.push('hover-message') };
  const text = { count: async () => 1, locator: () => group };
  const choice = { count: async () => 1, first() { return this; }, click: async () => calls.push('choose-emoji') };
  const dialog = { getByRole: () => choice };
  const react = { count: async () => 1, click: async () => calls.push('open-reactions') };
  const page = {
    goto: async () => calls.push('open-thread'), waitForTimeout: async () => {},
    url: () => 'https://www.instagram.com/direct/t/group-1/',
    getByText: (value, options) => {
      assert.equal(value, 'hello');
      assert.equal(options.exact, true);
      return text;
    },
    getByRole: (role) => role === 'dialog' ? dialog : react,
  };
  const sessionManager = { async acquire() { return { page, release: async () => calls.push('release') }; } };
  const actions = new InstagramInboxActions({ database, sessionManager });
  const result = await actions.setReaction({ threadId: 'group-1', messageId: 'latest-1', emoji: '🔥' });
  assert.equal(result.operation, 'reaction_set');
  assert.deepEqual(calls, ['open-thread', 'hover-message', 'open-reactions', 'choose-emoji', 'release']);
});

test('send supports group thread targeting and fail-closed rendered reply preparation', async (t) => {
  const database = setup(t);
  const received = [];
  const group = { count: async () => 1, hover: async () => received.push('hover') };
  const page = {
    getByText: () => ({ count: async () => 1, locator: () => group }),
    getByRole: () => ({ count: async () => 1, click: async () => received.push('reply') }),
  };
  const actions = new InstagramInboxActions({ database, sendMessage: async (input, hooks, dependencies) => {
    received.push(input);
    await dependencies.prepareReply({ page, messageId: input.replyToMessageId });
    return { status: 'submitted', thread_id: input.threadId, reply_to_message_id: input.replyToMessageId };
  } });
  const result = await actions.send({ threadId: 'group-1', replyToMessageId: 'latest-1', text: 'Reply' });
  assert.equal(result.thread_id, 'group-1');
  assert.equal(received[0].replyToMessageId, 'latest-1');
  assert.deepEqual(received.slice(1), ['hover', 'reply']);
});
