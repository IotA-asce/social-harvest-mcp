import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  downloadExportMedia,
  downloadProfileMedia,
  downloadRecordMedia,
} from '../src/instagram/media.js';
import { writeJson } from '../src/core/utils.js';

function fakeDownloader(rootDir) {
  const calls = [];
  return {
    rootDir,
    calls,
    stats: {
      references: 0,
      unique_urls: 0,
      downloaded: 0,
      existing: 0,
      failed: 0,
      bytes: 0,
    },
    async download({ url, relativeBase }) {
      calls.push({ url, relativeBase });
      this.stats.references += 1;
      this.stats.unique_urls += 1;
      this.stats.downloaded += 1;
      this.stats.bytes += url.length;
      return {
        status: 'downloaded',
        path: `media/${relativeBase}.jpg`,
        source_url: url,
        content_type: 'image/jpeg',
        size_bytes: url.length,
        sha256: 'a'.repeat(64),
        attempts: 1,
      };
    },
  };
}

test('profile and record media retain remote URLs and receive local metadata', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-record-media-'));
  const downloader = fakeDownloader(rootDir);
  const profile = { username: 'demo', profile_image_url: 'https://cdn.test/profile.jpg' };
  const record = {
    record_type: 'post',
    shortcode: 'ABC_123',
    media: [
      { type: 'image', source_url: 'https://cdn.test/image.jpg', thumbnail_url: null },
      {
        type: 'video',
        source_url: 'https://cdn.test/video.mp4',
        thumbnail_url: 'https://cdn.test/video-thumb.jpg',
      },
    ],
  };

  await downloadProfileMedia(profile, { downloader });
  await downloadRecordMedia(record, { downloader, downloadThumbnails: true });

  assert.equal(profile.profile_image_local.path, 'media/profile/profile-image.jpg');
  assert.equal(record.media[0].local.source.path, 'media/posts/ABC_123/001-source.jpg');
  assert.equal(record.media[1].local.source.path, 'media/posts/ABC_123/002-source.jpg');
  assert.equal(record.media[1].local.thumbnail.path, 'media/posts/ABC_123/002-thumbnail.jpg');
  assert.equal(record.media[1].source_url, 'https://cdn.test/video.mp4');
  assert.equal(downloader.calls.length, 4);
});

test('downloadExportMedia atomically enriches existing JSON and NDJSON exports', async () => {
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-harvest-backfill-'));
  writeJson(path.join(exportDir, 'profile.json'), {
    username: 'demo',
    profile_image_url: 'https://cdn.test/profile.jpg',
  });
  fs.writeFileSync(path.join(exportDir, 'posts.ndjson'), `${JSON.stringify({
    record_type: 'post',
    shortcode: 'ABC',
    media: [{ type: 'image', source_url: 'https://cdn.test/image.jpg' }],
  })}\n`);
  writeJson(path.join(exportDir, 'manifest.json'), {
    status: 'completed',
    options: {},
  });
  const downloader = fakeDownloader(exportDir);

  const result = await downloadExportMedia({ exportDir, downloader });

  const profile = JSON.parse(fs.readFileSync(path.join(exportDir, 'profile.json'), 'utf8'));
  const post = JSON.parse(fs.readFileSync(path.join(exportDir, 'posts.ndjson'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(exportDir, 'manifest.json'), 'utf8'));
  assert.equal(profile.profile_image_local.status, 'downloaded');
  assert.equal(post.media[0].local.source.status, 'downloaded');
  assert.equal(manifest.media.completeness, 'complete');
  assert.equal(manifest.options.downloadMedia, true);
  assert.equal(result.media.downloaded, 2);
  assert.deepEqual(fs.readdirSync(exportDir).filter((name) => name.includes('.tmp-')), []);
});

