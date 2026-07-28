import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  sendInstagramMessage,
  validateDirectSendOptions,
} from '../src/instagram/direct.js';

function temporaryAttachment(extension = '.jpg', bytes = 10) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-send-'));
  const file = path.join(directory, `fixture${extension}`);
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  return file;
}

test('validateDirectSendOptions validates every part before browser interaction', () => {
  const image = temporaryAttachment('.jpg');
  const options = validateDirectSendOptions({
    username: '@fixture.friend',
    text: ' hello ',
    attachments: [image],
    gifQuery: 'thumbs up',
    gifIndex: 2,
  });
  assert.equal(options.username, 'fixture.friend');
  assert.equal(options.text, 'hello');
  assert.deepEqual(options.attachments, [path.resolve(image)]);
  assert.equal(options.gifIndex, 2);
  assert.equal(validateDirectSendOptions({ threadId: 'group-1', text: 'hello' }).threadId, 'group-1');
  assert.throws(() => validateDirectSendOptions({ username: 'fixture.friend', threadId: 'group-1', text: 'hello' }),
    /exactly one/i);

  assert.throws(
    () => validateDirectSendOptions({ username: 'fixture.friend' }),
    /text, attachment, or GIF/i,
  );
  assert.throws(
    () => validateDirectSendOptions({ username: 'fixture.friend', attachments: ['/missing.jpg'] }),
    /does not exist/i,
  );
  assert.throws(
    () => validateDirectSendOptions({ username: 'fixture.friend', attachments: [temporaryAttachment('.gif')] }),
    /unsupported attachment type/i,
  );
  assert.throws(
    () => validateDirectSendOptions({
      username: 'fixture.friend',
      attachments: [temporaryAttachment('.jpg', 20)],
      maxAttachmentBytes: 5,
    }),
    /byte limit/i,
  );
});

test('sendInstagramMessage submits text, a validated attachment batch, and a GIF result as separate parts', async () => {
  const image = temporaryAttachment('.png');
  const calls = [];
  const editor = {
    count: async () => 1,
    fill: async (value) => calls.push(['fill-text', value]),
    press: async (key) => calls.push(['press', key]),
  };
  const fileInput = {
    count: async () => 1,
    getAttribute: async () => 'audio/*,.mp4,.mov,.png,.jpg,.jpeg',
    setInputFiles: async (files) => calls.push(['files', files]),
  };
  const gifButton = { click: async () => calls.push(['open-gif']) };
  const gifSearch = { fill: async (value) => calls.push(['gif-search', value]) };
  const gifResult = {
    count: async () => 3,
    nth(index) {
      return {
        getAttribute: async () => `Send Animated Image fixture ${index}`,
        click: async () => calls.push(['gif-result', index]),
      };
    },
  };
  const page = {
    goto: async (url) => calls.push(['goto', url]),
    waitForTimeout: async () => {},
    locator(selector) {
      if (selector === '[contenteditable="true"][role="textbox"]') return editor;
      if (selector === 'input[type="file"]') return fileInput;
      if (selector === 'svg[aria-label="Choose a GIF or sticker"]') return { first: () => gifButton };
      if (selector === '[role="dialog"] input[placeholder="Search stickers"]') return gifSearch;
      if (selector === '[role="dialog"] [aria-label^="Send Animated Image"]') return gifResult;
      throw new Error(`Unexpected selector: ${selector}`);
    },
  };
  const context = {
    pages: () => [page],
    close: async () => calls.push(['close']),
  };

  const result = await sendInstagramMessage({
    username: 'fixture.friend',
    text: 'hello',
    attachments: [image],
    gifQuery: 'thumbs up',
    gifIndex: 1,
  }, {}, {
    openContext: async () => context,
    findThread: async () => ({ thread_id: 'thread-1' }),
  });

  assert.deepEqual(result.parts.map((part) => part.type), ['text', 'attachments', 'gif_or_sticker']);
  assert.deepEqual(calls.filter(([name]) => ['fill-text', 'press', 'files', 'gif-result'].includes(name)), [
    ['fill-text', 'hello'],
    ['press', 'Enter'],
    ['files', [path.resolve(image)]],
    ['gif-result', 1],
  ]);
  assert.match(calls.find(([name]) => name === 'goto')[1], /\/direct\/t\/thread-1\/$/);
});
