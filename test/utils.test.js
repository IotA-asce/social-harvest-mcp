import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendNdjson, readJson, safeSegment, writeJson } from '../src/core/utils.js';
import { ExportStore } from '../src/core/export-store.js';
import { classifyContentUrl } from '../src/instagram/discover.js';

test('safeSegment normalizes usernames and paths', () => {
  assert.equal(safeSegment('@hello.world'), 'hello.world');
  assert.equal(safeSegment('../../bad path'), '.._.._bad_path');
});

test('classifyContentUrl accepts posts and reels', () => {
  assert.deepEqual(classifyContentUrl('https://www.instagram.com/p/ABC123/?x=1'), {
    type: 'posts', shortcode: 'ABC123', url: 'https://www.instagram.com/p/ABC123/',
  });
  assert.deepEqual(classifyContentUrl('https://www.instagram.com/reel/XYZ/'), {
    type: 'reels', shortcode: 'XYZ', url: 'https://www.instagram.com/reel/XYZ/',
  });
});

test('JSON and NDJSON helpers write parseable data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-'));
  const jsonFile = path.join(dir, 'a.json');
  const ndjsonFile = path.join(dir, 'b.ndjson');
  writeJson(jsonFile, { ok: true });
  appendNdjson(ndjsonFile, { n: 1 });
  appendNdjson(ndjsonFile, { n: 2 });
  assert.deepEqual(readJson(jsonFile), { ok: true });
  assert.equal(fs.readFileSync(ndjsonFile, 'utf8').trim().split('\n').length, 2);
});

test('ExportStore creates a manifest and records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-store-'));
  const store = new ExportStore({
    rootDir: dir,
    platform: 'instagram',
    target: 'demo',
    options: { includeStories: false, includeComments: true },
  });
  store.appendRecord('posts', { id: '1' });
  store.setMediaSummary({
    references: 2,
    unique_urls: 2,
    downloaded: 1,
    existing: 1,
    bytes: 42,
  });
  const manifest = store.complete();
  assert.equal(manifest.status, 'completed');
  assert.equal(manifest.counts.posts, 1);
  assert.equal(manifest.media.completeness, 'complete');
  assert.equal(manifest.media.bytes, 42);
  assert.ok(fs.existsSync(store.paths.posts));
});
