import fs from 'node:fs';
import path from 'node:path';

import {
  appendNdjson,
  ensureDir,
  nowIso,
  safeSegment,
  timestampSegment,
  writeJson,
} from './utils.js';

export class DirectStore {
  constructor({ rootDir, target, options }) {
    this.startedAt = nowIso();
    this.target = safeSegment(target);
    this.directory = path.join(
      path.resolve(rootDir),
      'instagram',
      this.target,
      timestampSegment(new Date(this.startedAt)),
    );
    ensureDir(this.directory);
    this.paths = {
      manifest: path.join(this.directory, 'manifest.json'),
      thread: path.join(this.directory, 'thread.json'),
      messages: path.join(this.directory, 'messages.ndjson'),
      errors: path.join(this.directory, 'errors.ndjson'),
    };
    this.manifest = {
      schema_version: '1.0.0',
      exporter: { name: 'social-harvest-mcp', version: '0.1.0' },
      platform: 'instagram',
      export_type: 'direct_message_history',
      target: this.target,
      started_at: this.startedAt,
      completed_at: null,
      status: 'running',
      output_directory: this.directory,
      options,
      counts: { messages: 0, attachments: 0, errors: 0 },
      media: {
        enabled: options.downloadMedia !== false,
        references: 0,
        unique_urls: 0,
        downloaded: 0,
        existing: 0,
        failed: 0,
        bytes: 0,
        completeness: options.downloadMedia === false ? 'not_requested' : 'unknown',
      },
      notes: [
        'This snapshot contains private, session-accessible Instagram messages and must not be committed.',
        'Opening or fetching a conversation may produce Instagram’s normal read-state behavior.',
      ],
    };
    this.flush();
  }

  flush() {
    writeJson(this.paths.manifest, this.manifest);
  }

  writeHistory({ thread, messages }) {
    writeJson(this.paths.thread, thread);
    fs.writeFileSync(
      this.paths.messages,
      messages.map((message) => JSON.stringify(message)).join('\n') + (messages.length ? '\n' : ''),
      'utf8',
    );
    this.manifest.counts.messages = messages.length;
    this.manifest.counts.attachments = messages.reduce(
      (total, message) => total + (message.attachments?.length || 0),
      0,
    );
    this.flush();
  }

  appendError(error) {
    appendNdjson(this.paths.errors, { occurred_at: nowIso(), ...error });
    this.manifest.counts.errors += 1;
    this.flush();
  }

  complete({ media = null, notes = [] } = {}) {
    if (media) {
      const available = media.downloaded + media.existing;
      this.manifest.media = {
        ...this.manifest.media,
        ...media,
        completeness: media.failed > 0
          ? 'partial'
          : (available >= media.unique_urls ? 'complete' : 'unknown'),
      };
    }
    this.manifest.notes.push(...notes);
    this.manifest.status = 'completed';
    this.manifest.completed_at = nowIso();
    this.flush();
    return this.manifest;
  }

  fail(error) {
    this.manifest.status = 'failed';
    this.manifest.completed_at = nowIso();
    this.manifest.failure = error;
    this.flush();
  }

  listFiles() {
    return fs.readdirSync(this.directory).sort().map((name) => {
      const file = path.join(this.directory, name);
      return { name, path: file, size_bytes: fs.statSync(file).size };
    });
  }
}

