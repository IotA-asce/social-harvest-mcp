import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';

import { MediaDownloader } from '../core/media-downloader.js';
import { readJson, safeSegment, sha256 } from '../core/utils.js';

const RECORD_FILES = ['posts.ndjson', 'reels.ndjson', 'stories.ndjson'];

function recordDirectory(record) {
  const type = {
    post: 'posts',
    reel: 'reels',
    story: 'stories',
    direct_message: 'messages',
  }[record?.record_type] || 'records';
  const identity = safeSegment(
    record?.shortcode || record?.platform_id || record?.message_id || record?.item_id || 'unknown',
  );
  return `${type}/${identity}`;
}

function localResult(result) {
  if (!result) return null;
  return {
    status: result.status,
    path: result.path || null,
    content_type: result.content_type || null,
    size_bytes: result.size_bytes ?? null,
    sha256: result.sha256 || null,
    attempts: result.attempts ?? null,
    ...(result.error ? { error: result.error } : {}),
  };
}

export async function downloadProfileMedia(profile, { downloader }) {
  if (!profile?.profile_image_url) return profile;
  profile.profile_image_local = localResult(await downloader.download({
    url: profile.profile_image_url,
    relativeBase: 'profile/profile-image',
  }));
  return profile;
}

export async function downloadRecordMedia(record, {
  downloader,
  downloadThumbnails = true,
}) {
  if (!Array.isArray(record?.media)) return record;
  const directory = recordDirectory(record);
  await Promise.all(record.media.map(async (asset, index) => {
    const number = String(index + 1).padStart(3, '0');
    const local = {};
    if (asset?.source_url) {
      local.source = localResult(await downloader.download({
        url: asset.source_url,
        relativeBase: `${directory}/${number}-source`,
      }));
    }
    if (downloadThumbnails && asset?.thumbnail_url) {
      local.thumbnail = localResult(await downloader.download({
        url: asset.thumbnail_url,
        relativeBase: `${directory}/${number}-thumbnail`,
      }));
    }
    if (Object.keys(local).length) asset.local = local;
  }));
  return record;
}

export async function downloadDirectMessageMedia(message, { downloader }) {
  if (!Array.isArray(message?.attachments)) return message;
  const directory = recordDirectory(message);
  await Promise.all(message.attachments.map(async (attachment, index) => {
    if (!attachment?.source_url) return;
    const number = String(index + 1).padStart(3, '0');
    attachment.local = {
      source: localResult(await downloader.download({
        url: attachment.source_url,
        relativeBase: `${directory}/${number}-source`,
      })),
    };
  }));
  return message;
}

export async function downloadInboxMessageMedia(message, {
  downloader,
  database,
  threadId = message?.thread_id,
}) {
  if (!Array.isArray(message?.attachments)) return [];
  return Promise.all(message.attachments.map(async (attachment, index) => {
    if (!attachment?.source_url) return null;
    const result = await downloader.download({
      url: attachment.source_url,
      relativeBase: `incoming/${sha256(attachment.source_url)}`,
    });
    if (!['downloaded', 'existing'].includes(result.status)) {
      database.updateAttachment({ threadId, messageId: message.message_id, attachmentIndex: index,
        status: 'failed', error: result.error || { message: 'Media download failed.' } });
      return result;
    }
    const source = path.resolve(database.rootDir, result.path);
    const extension = path.extname(source);
    const relative = path.join('media', result.sha256.slice(0, 2), `${result.sha256}${extension}`);
    const target = path.resolve(database.rootDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (source !== target) {
      if (fs.existsSync(target)) fs.unlinkSync(source);
      else fs.renameSync(source, target);
    }
    fs.chmodSync(target, 0o600);
    database.updateAttachment({ threadId, messageId: message.message_id, attachmentIndex: index,
      localPath: relative, contentType: result.content_type, sizeBytes: result.size_bytes,
      sha256: result.sha256, status: 'downloaded', error: null });
    return { ...result, path: relative };
  }));
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
}

async function rewriteNdjson(file, transform) {
  if (!fs.existsSync(file)) return 0;
  const temporary = `${file}.tmp-${process.pid}`;
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const output = fs.createWriteStream(temporary, { encoding: 'utf8', flags: 'wx' });
  let count = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const transformed = await transform(JSON.parse(line));
      if (!output.write(`${JSON.stringify(transformed)}\n`)) await once(output, 'drain');
      count += 1;
    }
    output.end();
    await once(output, 'close');
    fs.renameSync(temporary, file);
    return count;
  } catch (error) {
    lines.close();
    input.destroy();
    output.destroy();
    await fs.promises.unlink(temporary).catch(() => {});
    throw error;
  }
}

function mediaSummary(downloader) {
  const stats = { ...downloader.stats };
  const available = stats.downloaded + stats.existing;
  return {
    enabled: true,
    ...stats,
    completeness: stats.failed > 0
      ? 'partial'
      : (available >= stats.unique_urls ? 'complete' : 'unknown'),
  };
}

export async function downloadExportMedia({
  exportDir,
  downloader = null,
  downloadThumbnails = true,
  concurrency = 4,
  retries = 2,
  maxBytes = 500 * 1024 * 1024,
  onProgress = null,
}) {
  const resolved = path.resolve(exportDir || '');
  const manifestFile = path.join(resolved, 'manifest.json');
  if (!exportDir || !fs.existsSync(manifestFile)) {
    throw new Error('exportDir must contain a Social Harvest manifest.json file.');
  }
  const activeDownloader = downloader || new MediaDownloader({
    rootDir: resolved,
    concurrency,
    retries,
    maxBytes,
  });

  const profileFile = path.join(resolved, 'profile.json');
  if (fs.existsSync(profileFile)) {
    const profile = readJson(profileFile);
    if (!profile) throw new Error('profile.json is not valid JSON.');
    await downloadProfileMedia(profile, { downloader: activeDownloader });
    writeJsonAtomic(profileFile, profile);
    onProgress?.({ stage: 'download_media', file: 'profile.json' });
  }

  let records = 0;
  for (const name of RECORD_FILES) {
    const file = path.join(resolved, name);
    records += await rewriteNdjson(file, async (record) => {
      await downloadRecordMedia(record, {
        downloader: activeDownloader,
        downloadThumbnails,
      });
      onProgress?.({
        stage: 'download_media',
        file: name,
        record: record.shortcode || record.platform_id || null,
      });
      return record;
    });
  }

  const manifest = readJson(manifestFile);
  if (!manifest) throw new Error('manifest.json is not valid JSON.');
  manifest.options = {
    ...(manifest.options || {}),
    downloadMedia: true,
    downloadThumbnails,
  };
  manifest.media = {
    ...(manifest.media || {}),
    ...mediaSummary(activeDownloader),
    thumbnails_enabled: downloadThumbnails,
  };
  writeJsonAtomic(manifestFile, manifest);

  return {
    exportDir: resolved,
    records,
    media: manifest.media,
  };
}
