import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  MediaDownloader,
  extensionForMedia,
} from '../src/core/media-downloader.js';

async function fixtureServer() {
  let flakyCalls = 0;
  const server = http.createServer((request, response) => {
    if (request.url === '/image') {
      response.writeHead(200, { 'content-type': 'image/jpeg' });
      response.end('fixture-image');
      return;
    }
    if (request.url === '/flaky') {
      flakyCalls += 1;
      if (flakyCalls === 1) {
        response.writeHead(503);
        response.end('retry');
      } else {
        response.writeHead(200, { 'content-type': 'video/mp4' });
        response.end('fixture-video');
      }
      return;
    }
    if (request.url === '/large') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end('0123456789');
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test('extensionForMedia prefers a supported MIME type and falls back to the URL', () => {
  assert.equal(extensionForMedia('image/jpeg', 'https://example.test/file.bin'), '.jpg');
  assert.equal(extensionForMedia('application/octet-stream', 'https://example.test/file.webp?x=1'), '.webp');
  assert.equal(extensionForMedia('text/html', 'https://example.test/file'), null);
});

test('MediaDownloader streams, hashes, retries, deduplicates, and resumes files', async () => {
  const fixture = await fixtureServer();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-media-'));
  try {
    const downloader = new MediaDownloader({ rootDir, retries: 1, retryDelayMs: 1 });
    const image = await downloader.download({
      url: `${fixture.baseUrl}/image`,
      relativeBase: 'posts/ABC/001-source',
    });
    assert.equal(image.status, 'downloaded');
    assert.equal(image.path, 'media/posts/ABC/001-source.jpg');
    assert.equal(image.size_bytes, 13);
    assert.equal(image.sha256, crypto.createHash('sha256').update('fixture-image').digest('hex'));
    assert.equal(fs.readFileSync(path.join(rootDir, image.path), 'utf8'), 'fixture-image');

    const duplicate = await downloader.download({
      url: `${fixture.baseUrl}/image`,
      relativeBase: 'posts/OTHER/001-source',
    });
    assert.deepEqual(duplicate, image);

    const video = await downloader.download({
      url: `${fixture.baseUrl}/flaky`,
      relativeBase: 'reels/XYZ/001-source',
    });
    assert.equal(video.status, 'downloaded');
    assert.equal(video.attempts, 2);

    const resumedDownloader = new MediaDownloader({ rootDir });
    const resumed = await resumedDownloader.download({
      url: `${fixture.baseUrl}/image`,
      relativeBase: 'posts/ABC/001-source',
    });
    assert.equal(resumed.status, 'existing');
    assert.equal(resumed.sha256, image.sha256);
    assert.deepEqual(fs.readdirSync(path.dirname(path.join(rootDir, image.path))), ['001-source.jpg']);
  } finally {
    await fixture.close();
  }
});

test('MediaDownloader records bounded failures and prevents path traversal', async () => {
  const fixture = await fixtureServer();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-media-'));
  try {
    const downloader = new MediaDownloader({ rootDir, maxBytes: 5, retries: 0 });
    const tooLarge = await downloader.download({
      url: `${fixture.baseUrl}/large`,
      relativeBase: 'posts/ABC/001-source',
    });
    assert.equal(tooLarge.status, 'failed');
    assert.match(tooLarge.error.message, /byte limit/i);
    assert.equal(fs.existsSync(path.join(rootDir, 'media/posts/ABC/001-source.png')), false);
    assert.deepEqual(fs.readdirSync(path.join(rootDir, 'media/posts/ABC')), []);

    await assert.rejects(
      downloader.download({ url: `${fixture.baseUrl}/image`, relativeBase: '../../escape' }),
      /inside the media directory/i,
    );
  } finally {
    await fixture.close();
  }
});

