import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  findDirectThread,
  normalizeDirectHistory,
  normalizeDirectMessage,
} from '../src/instagram/direct-adapters.js';

const fixture = JSON.parse(fs.readFileSync(
  new URL('./fixtures/instagram-direct-thread.json', import.meta.url),
  'utf8',
));

test('findDirectThread matches an exact username case-insensitively', () => {
  assert.equal(findDirectThread(fixture, 'Fixture.Friend').thread_id, 'thread-1');
  assert.equal(findDirectThread(fixture, 'fixture.friend.extra').thread_id, 'thread-2');
  assert.equal(findDirectThread(fixture, 'fixture'), null);
  assert.equal(findDirectThread({ inbox: { threads: [{
    thread_id: 'group-thread',
    is_group: true,
    users: [{ username: 'fixture.friend' }, { username: 'another.friend' }],
  }] } }, 'fixture.friend'), null);
});

test('normalizeDirectHistory returns the newest bounded messages in chronological order', () => {
  const history = normalizeDirectHistory(fixture.inbox.threads[0], {
    viewer: fixture.viewer,
    targetUsername: 'fixture.friend',
    limit: 5,
  });
  assert.equal(history.thread.thread_id, 'thread-1');
  assert.equal(history.thread.participants[0].username, 'fixture.friend');
  assert.equal(history.messages.length, 5);
  assert.deepEqual(history.messages.map((message) => message.message_id), [
    'm2', 'm3', 'm4', 'm5', 'm6',
  ]);
  assert.equal(history.messages[0].direction, 'outgoing');
  assert.equal(history.messages[0].reply_to_message_id, 'm1');
  assert.equal(history.messages[0].reactions[0].emoji, '❤️');
  assert.equal(history.messages[4].item_type, 'action_log');
  assert.equal(history.messages[4].unsupported, true);
});

test('normalizeDirectMessage extracts downloadable image, video, GIF, and audio assets', () => {
  const thread = fixture.inbox.threads[0];
  const messages = thread.items.map((item) => normalizeDirectMessage(item, {
    thread,
    viewer: fixture.viewer,
  }));
  const byId = new Map(messages.map((message) => [message.message_id, message]));

  assert.deepEqual(byId.get('m2').attachments.map((asset) => asset.type), ['image']);
  assert.deepEqual(byId.get('m3').attachments.map((asset) => asset.type).sort(), ['image', 'video']);
  assert.deepEqual(byId.get('m4').attachments.map((asset) => asset.type), ['gif']);
  assert.deepEqual(byId.get('m5').attachments.map((asset) => asset.type), ['audio']);
  assert.equal(byId.get('m1').text, 'Hello from a synthetic fixture');
  assert.equal(byId.get('m1').sent_at, '2023-11-14T22:13:21.000Z');
});
