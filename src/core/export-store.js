import fs from 'node:fs';
import path from 'node:path';
import {
  appendNdjson,
  ensureDir,
  nowIso,
  readJson,
  safeSegment,
  timestampSegment,
  writeJson,
} from './utils.js';

export class ExportStore {
  constructor({ rootDir, platform, target, options }) {
    this.rootDir = path.resolve(rootDir);
    this.platform = platform;
    this.target = safeSegment(target);
    this.startedAt = nowIso();
    this.exportDir = path.join(
      this.rootDir,
      safeSegment(platform),
      this.target,
      timestampSegment(new Date(this.startedAt)),
    );
    ensureDir(this.exportDir);

    this.paths = {
      manifest: path.join(this.exportDir, 'manifest.json'),
      profile: path.join(this.exportDir, 'profile.json'),
      posts: path.join(this.exportDir, 'posts.ndjson'),
      reels: path.join(this.exportDir, 'reels.ndjson'),
      stories: path.join(this.exportDir, 'stories.ndjson'),
      comments: path.join(this.exportDir, 'comments.ndjson'),
      errors: path.join(this.exportDir, 'errors.ndjson'),
      checkpoint: path.join(this.exportDir, 'checkpoint.json'),
    };

    this.manifest = {
      schema_version: '1.0.0',
      exporter: { name: 'social-harvest-mcp', version: '0.1.0' },
      platform,
      target: this.target,
      started_at: this.startedAt,
      completed_at: null,
      status: 'running',
      output_directory: this.exportDir,
      options,
      counts: { posts: 0, reels: 0, stories: 0, comments: 0, errors: 0 },
      media: {
        enabled: options.downloadMedia !== false,
        thumbnails_enabled: options.downloadThumbnails !== false,
        references: 0,
        unique_urls: 0,
        downloaded: 0,
        existing: 0,
        failed: 0,
        bytes: 0,
        completeness: options.downloadMedia === false ? 'not_requested' : 'unknown',
      },
      completeness: {
        posts: 'unknown',
        reels: 'unknown',
        stories: options.includeStories ? 'unknown' : 'not_requested',
        comments: options.includeComments ? 'unknown' : 'not_requested',
      },
      notes: [
        'Completeness means all records discoverable in this browser session up to configured limits, not all records ever created.',
      ],
    };
    this.flushManifest();
  }

  flushManifest() {
    writeJson(this.paths.manifest, this.manifest);
  }

  writeProfile(profile) {
    writeJson(this.paths.profile, profile);
  }

  appendRecord(type, record) {
    const file = this.paths[type];
    if (!file) throw new Error(`Unknown export record type: ${type}`);
    appendNdjson(file, record);
    if (Object.hasOwn(this.manifest.counts, type)) {
      this.manifest.counts[type] += 1;
      this.flushManifest();
    }
  }

  appendError(error) {
    appendNdjson(this.paths.errors, error);
    this.manifest.counts.errors += 1;
    this.flushManifest();
  }

  checkpoint(value) {
    writeJson(this.paths.checkpoint, { updated_at: nowIso(), ...value });
  }

  setMediaSummary(summary = {}) {
    this.manifest.media = {
      ...this.manifest.media,
      ...summary,
    };
    const attempted = this.manifest.media.downloaded + this.manifest.media.existing;
    if (this.manifest.media.enabled) {
      this.manifest.media.completeness = this.manifest.media.failed > 0
        ? 'partial'
        : (attempted >= this.manifest.media.unique_urls ? 'complete' : 'unknown');
    }
    this.flushManifest();
  }

  previousCheckpoint() {
    return readJson(this.paths.checkpoint, null);
  }

  complete({ completeness = {}, notes = [] } = {}) {
    this.manifest.status = 'completed';
    this.manifest.completed_at = nowIso();
    this.manifest.completeness = {
      ...this.manifest.completeness,
      ...completeness,
    };
    this.manifest.notes.push(...notes);
    this.flushManifest();
    return this.manifest;
  }

  fail(error) {
    this.manifest.status = 'failed';
    this.manifest.completed_at = nowIso();
    this.manifest.failure = error;
    this.flushManifest();
    return this.manifest;
  }

  listFiles() {
    return fs.readdirSync(this.exportDir).map((name) => {
      const fullPath = path.join(this.exportDir, name);
      const stat = fs.statSync(fullPath);
      return { name, path: fullPath, size_bytes: stat.size };
    });
  }
}
