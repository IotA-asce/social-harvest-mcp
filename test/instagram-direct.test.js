import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  captureInstagramMessages,
  DirectError,
  fetchDirectConversation,
  normalizeDirectOptions,
} from '../src/instagram/direct.js';

function item(id, timestamp) {
  return {
    item_id: id,
    message_id: `transport-${id}`,
    user_id: id === 'm2' ? '100' : '200',
    timestamp,
    item_type: 'text',
    text: `fixture-${id}`,
  };
}

test('normalizeDirectOptions strictly bounds usernames and history limits', () => {
  assert.equal(normalizeDirectOptions({ username: '@Fixture.User', limit: 5000 }).username, 'Fixture.User');
  assert.equal(normalizeDirectOptions({ username: 'Fixture.User', limit: 5000 }).limit, 1000);
  assert.throws(() => normalizeDirectOptions({ username: '../bad' }), /valid Instagram username/i);
});

test('fetchDirectConversation paginates inbox and history with exact matching and deduplication', async () => {
  const calls = [];
  const request = async (pathname, params) => {
    calls.push({ pathname, params: { ...params } });
    if (pathname.endsWith('/inbox/') && !params.cursor) {
      return {
        viewer: { pk: '100', username: 'fixture.viewer' },
        inbox: {
          threads: [{
            thread_id: 'wrong-thread',
            users: [{ pk: '201', username: 'fixture.friend.extra' }],
          }],
          has_older: true,
          oldest_cursor: 'inbox-2',
        },
        status: 'ok',
      };
    }
    if (pathname.endsWith('/inbox/') && params.cursor === 'inbox-2') {
      return {
        viewer: { pk: '100', username: 'fixture.viewer' },
        inbox: {
          threads: [{
            thread_id: 'thread-1',
            viewer_id: '100',
            users: [{ pk: '200', username: 'fixture.friend' }],
          }],
          has_older: false,
        },
        status: 'ok',
      };
    }
    if (pathname.includes('/threads/thread-1/') && !params.cursor) {
      return {
        thread: {
          thread_id: 'thread-1',
          viewer_id: '100',
          users: [{ pk: '200', username: 'fixture.friend' }],
          items: [item('m3', 1700000003000000), item('m2', 1700000002000000)],
          has_older: true,
          oldest_cursor: 'messages-2',
        },
        status: 'ok',
      };
    }
    if (pathname.includes('/threads/thread-1/') && params.cursor === 'messages-2') {
      return {
        thread: {
          thread_id: 'thread-1',
          viewer_id: '100',
          users: [{ pk: '200', username: 'fixture.friend' }],
          items: [item('m2', 1700000002000000), item('m1', 1700000001000000)],
          has_older: false,
        },
        status: 'ok',
      };
    }
    throw new Error(`Unexpected request: ${pathname}`);
  };

  const history = await fetchDirectConversation({
    request,
    username: 'fixture.friend',
    limit: 3,
    maxThreadPages: 5,
    maxMessagePages: 5,
  });

  assert.deepEqual(history.messages.map((message) => message.message_id), ['m1', 'm2', 'm3']);
  assert.equal(history.thread.target_username, 'fixture.friend');
  assert.equal(history.scanned_thread_pages, 2);
  assert.equal(history.scanned_message_pages, 2);
  assert.equal(calls[1].params.cursor, 'inbox-2');
  assert.equal(calls[3].params.cursor, 'messages-2');
});

test('fetchDirectConversation reports missing exact threads with a structured error', async () => {
  const request = async () => ({
    viewer: { pk: '100', username: 'fixture.viewer' },
    inbox: { threads: [], has_older: false },
    status: 'ok',
  });
  await assert.rejects(
    fetchDirectConversation({ request, username: 'missing.user' }),
    (error) => error instanceof DirectError && error.code === 'direct_thread_not_found',
  );
});

test('captureInstagramMessages saves the full bounded snapshot but returns only the preview', async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-direct-store-'));
  const inboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-direct-inbox-'));
  const page = {
    goto: async () => {},
    waitForTimeout: async () => {},
    url: () => 'https://www.instagram.com/direct/inbox/',
  };
  const context = {
    pages: () => [page],
    close: async () => {},
  };
  const request = async (pathname) => {
    if (pathname.endsWith('/inbox/')) {
      return {
        viewer: { pk: '100', username: 'fixture.viewer' },
        inbox: {
          threads: [{
            thread_id: 'thread-1',
            viewer_id: '100',
            users: [{ pk: '200', username: 'fixture.friend' }],
          }],
          has_older: false,
        },
        status: 'ok',
      };
    }
    return {
      thread: {
        thread_id: 'thread-1',
        viewer_id: '100',
        users: [{ pk: '200', username: 'fixture.friend' }],
        items: [item('m2', 1700000002000000), item('m1', 1700000001000000)],
        has_older: false,
      },
      status: 'ok',
    };
  };

  const result = await captureInstagramMessages({
    username: 'fixture.friend',
    outputDir,
    inboxDir,
    limit: 10,
    previewLimit: 1,
    downloadMedia: false,
  }, {}, {
    openContext: async () => context,
    request,
  });

  assert.equal(result.messages_saved, 2);
  assert.equal(result.messages_returned, 1);
  assert.equal(result.messages[0].message_id, 'm2');
  assert.equal(fs.readFileSync(result.files.find((file) => file.name === 'messages.ndjson').path, 'utf8').trim().split('\n').length, 2);
  assert.equal(result.manifest.media.completeness, 'not_requested');
  assert.equal(result.inbox_upsert.inserted_messages, 2);
  fs.rmSync(inboxDir, { recursive: true, force: true });
});
