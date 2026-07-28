import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ensureDir } from './utils.js';

const MEDIA_EXTENSIONS = new Set([
  '.gif', '.jpeg', '.jpg', '.m4a', '.mov', '.mp3', '.mp4', '.ogg', '.png', '.webm', '.webp',
]);

const MIME_EXTENSIONS = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['video/mp4', '.mp4'],
  ['video/quicktime', '.mov'],
  ['video/webm', '.webm'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/x-m4a', '.m4a'],
  ['audio/ogg', '.ogg'],
  ['audio/webm', '.webm'],
]);

const EXTENSION_MIMES = new Map([...MIME_EXTENSIONS].map(([mime, extension]) => [extension, mime]));

function normalizedMime(value) {
  return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

export function extensionForMedia(contentType, url) {
  const mimeExtension = MIME_EXTENSIONS.get(normalizedMime(contentType));
  if (mimeExtension) return mimeExtension;
  try {
    const extension = path.extname(new URL(url).pathname).toLowerCase();
    return MEDIA_EXTENSIONS.has(extension) ? (extension === '.jpeg' ? '.jpg' : extension) : null;
  } catch {
    return null;
  }
}

function errorValue(error) {
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
  };
}

function isRetryable(error) {
  return error?.retryable !== false;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fileDigest(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest('hex'), size_bytes: size };
}

export class MediaDownloader {
  constructor({
    rootDir,
    fetchImpl = globalThis.fetch,
    concurrency = 4,
    maxBytes = 500 * 1024 * 1024,
    retries = 2,
    retryDelayMs = 400,
  }) {
    if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.');
    this.rootDir = path.resolve(rootDir);
    this.mediaDir = path.join(this.rootDir, 'media');
    this.fetchImpl = fetchImpl;
    this.concurrency = Math.max(1, Math.min(16, Number.parseInt(concurrency, 10) || 4));
    this.maxBytes = Number(maxBytes);
    this.retries = Math.max(0, Number.parseInt(retries, 10) || 0);
    this.retryDelayMs = Math.max(0, Number.parseInt(retryDelayMs, 10) || 0);
    this.cache = new Map();
    this.active = 0;
    this.queue = [];
    this.stats = {
      references: 0,
      unique_urls: 0,
      downloaded: 0,
      existing: 0,
      failed: 0,
      bytes: 0,
    };
    ensureDir(this.mediaDir);
  }

  async withSlot(operation) {
    if (this.active >= this.concurrency) {
      await new Promise((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await operation();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }

  resolveBase(relativeBase) {
    if (!relativeBase || path.isAbsolute(relativeBase)) {
      throw new Error('Media paths must resolve inside the media directory.');
    }
    const resolved = path.resolve(this.mediaDir, relativeBase);
    if (resolved !== this.mediaDir && !resolved.startsWith(`${this.mediaDir}${path.sep}`)) {
      throw new Error('Media paths must resolve inside the media directory.');
    }
    return resolved;
  }

  findExisting(basePath) {
    const directory = path.dirname(basePath);
    if (!fs.existsSync(directory)) return null;
    const baseName = path.basename(basePath);
    const match = fs.readdirSync(directory).find((name) => {
      if (!name.startsWith(`${baseName}.`) || name.includes('.part-')) return false;
      return MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase());
    });
    return match ? path.join(directory, match) : null;
  }

  async existingResult(file, url) {
    const digest = await fileDigest(file);
    const extension = path.extname(file).toLowerCase();
    return {
      status: 'existing',
      path: path.relative(this.rootDir, file),
      source_url: url,
      content_type: EXTENSION_MIMES.get(extension) || 'application/octet-stream',
      ...digest,
      attempts: 0,
    };
  }

  async download({ url, relativeBase }) {
    this.stats.references += 1;
    const basePath = this.resolveBase(relativeBase);
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new TypeError('Media URL must be a valid HTTP(S) URL.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new TypeError('Media URL must use HTTP or HTTPS.');
    }

    if (this.cache.has(parsed.href)) return this.cache.get(parsed.href);
    this.stats.unique_urls += 1;
    const pending = this.withSlot(() => this.downloadUnique({ url: parsed.href, basePath }));
    this.cache.set(parsed.href, pending);
    return pending;
  }

  async downloadUnique({ url, basePath }) {
    const existing = this.findExisting(basePath);
    if (existing) {
      const result = await this.existingResult(existing, url);
      this.stats.existing += 1;
      this.stats.bytes += result.size_bytes;
      return result;
    }

    let lastError;
    for (let attempt = 1; attempt <= this.retries + 1; attempt += 1) {
      try {
        const result = await this.downloadAttempt({ url, basePath, attempt });
        this.stats.downloaded += 1;
        this.stats.bytes += result.size_bytes;
        return result;
      } catch (error) {
        lastError = error;
        if (attempt > this.retries || !isRetryable(error)) break;
        await wait(this.retryDelayMs * attempt);
      }
    }

    this.stats.failed += 1;
    return {
      status: 'failed',
      source_url: url,
      error: errorValue(lastError),
      attempts: this.retries + 1,
    };
  }

  async downloadAttempt({ url, basePath, attempt }) {
    const response = await this.fetchImpl(url, { redirect: 'follow' });
    if (!response.ok) {
      const error = new Error(`Media request failed with HTTP ${response.status}.`);
      error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw error;
    }

    const contentType = normalizedMime(response.headers.get('content-type'));
    const extension = extensionForMedia(contentType, response.url || url);
    if (!extension) {
      const error = new Error(`Unsupported media content type: ${contentType || 'unknown'}.`);
      error.retryable = false;
      throw error;
    }
    const declaredBytes = Number(response.headers.get('content-length')) || 0;
    if (declaredBytes > this.maxBytes) {
      const error = new Error(`Media exceeds the configured byte limit (${this.maxBytes}).`);
      error.retryable = false;
      throw error;
    }
    if (!response.body) {
      const error = new Error('Media response has no body.');
      error.retryable = true;
      throw error;
    }

    const finalPath = `${basePath}${extension}`;
    ensureDir(path.dirname(finalPath));
    const temporaryPath = `${basePath}.part-${process.pid}-${crypto.randomUUID()}`;
    const handle = await fs.promises.open(temporaryPath, 'wx');
    const hash = crypto.createHash('sha256');
    let size = 0;
    try {
      for await (const rawChunk of response.body) {
        const chunk = Buffer.from(rawChunk);
        size += chunk.length;
        if (size > this.maxBytes) {
          const error = new Error(`Media exceeds the configured byte limit (${this.maxBytes}).`);
          error.retryable = false;
          throw error;
        }
        hash.update(chunk);
        await handle.write(chunk);
      }
      await handle.sync();
      await handle.close();
      await fs.promises.rename(temporaryPath, finalPath);
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.promises.unlink(temporaryPath).catch(() => {});
      throw error;
    }

    return {
      status: 'downloaded',
      path: path.relative(this.rootDir, finalPath),
      source_url: url,
      content_type: contentType || EXTENSION_MIMES.get(extension) || 'application/octet-stream',
      size_bytes: size,
      sha256: hash.digest('hex'),
      attempts: attempt,
    };
  }
}
