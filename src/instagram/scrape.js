import path from 'node:path';
import { ExportStore } from '../core/export-store.js';
import { MediaDownloader } from '../core/media-downloader.js';
import { asError, clampInt, nowIso, sleep } from '../core/utils.js';
import { discoverContentUrls } from './discover.js';
import { extractContent, extractProfile, extractStories } from './extract.js';
import { downloadProfileMedia, downloadRecordMedia } from './media.js';
import { instagramSessionManager } from './session-manager.js';

export function normalizeOptions(input = {}) {
  return {
    username: String(input.username || '').replace(/^@/, '').trim(),
    outputDir: path.resolve(input.outputDir || './exports'),
    profileDir: path.resolve(input.profileDir || './.playwright-profile/instagram'),
    headless: input.headless !== false,
    maxItems: clampInt(input.maxItems, 1, 5000, 30),
    maxComments: clampInt(input.maxComments, 0, 5000, 100),
    includeComments: input.includeComments !== false,
    includeStories: input.includeStories === true,
    maxStories: clampInt(input.maxStories, 1, 100, 20),
    downloadMedia: input.downloadMedia !== false,
    downloadThumbnails: input.downloadThumbnails !== false,
    mediaConcurrency: clampInt(input.mediaConcurrency, 1, 16, 4),
    mediaRetries: clampInt(input.mediaRetries, 0, 5, 2),
    maxMediaBytes: clampInt(input.maxMediaBytes, 1024 * 1024, 2_147_483_647, 500 * 1024 * 1024),
    minDelayMs: clampInt(input.minDelayMs, 250, 60_000, 1200),
    maxScrolls: clampInt(input.maxScrolls, 1, 500, 50),
  };
}

export async function scrapeInstagram(input, hooks = {}) {
  const options = normalizeOptions(input);
  if (!options.username) throw new Error('username is required');

  const store = new ExportStore({
    rootDir: options.outputDir,
    platform: 'instagram',
    target: options.username,
    options,
  });
  const downloader = options.downloadMedia
    ? new MediaDownloader({
        rootDir: store.exportDir,
        concurrency: options.mediaConcurrency,
        retries: options.mediaRetries,
        maxBytes: options.maxMediaBytes,
      })
    : null;

  let lease;
  try {
    hooks.onProgress?.({ stage: 'launch', exportDir: store.exportDir });
    lease = await instagramSessionManager.acquire({
      profileDir: options.profileDir,
      headless: options.headless,
      purpose: 'profile-export',
    });
    const { page } = lease;

    const discovery = await discoverContentUrls(page, {
      username: options.username,
      maxItems: options.maxItems,
      maxScrolls: options.maxScrolls,
      scrollDelayMs: options.minDelayMs,
      onProgress: hooks.onProgress,
    });

    const profile = await extractProfile(page, options.username, { user: discovery.profileUser });
    if (downloader) {
      hooks.onProgress?.({ stage: 'download_media', kind: 'profile' });
      await downloadProfileMedia(profile, { downloader });
      store.setMediaSummary(downloader.stats);
    }
    store.writeProfile(profile);
    hooks.onProgress?.({ stage: 'profile', username: options.username });

    if (!discovery.items.length && Number(profile.metrics?.posts) > 0) {
      throw new Error(
        'Instagram reports existing media, but no posts or reels could be discovered. '
        + 'The current Instagram adapter is incompatible with this profile response.',
      );
    }

    store.checkpoint({
      stage: 'content',
      discovered: discovery.items.map((item) => item.url),
      completed: [],
    });

    const completed = [];
    for (let index = 0; index < discovery.items.length; index += 1) {
      const item = discovery.items[index];
      hooks.onProgress?.({
        stage: 'extract',
        current: index + 1,
        total: discovery.items.length,
        url: item.url,
      });

      try {
        const { record, comments } = await extractContent(page, item, {
          includeComments: options.includeComments,
          maxComments: options.maxComments,
        });
        if (downloader) {
          hooks.onProgress?.({
            stage: 'download_media',
            kind: record.record_type,
            current: index + 1,
            total: discovery.items.length,
            url: item.url,
          });
          await downloadRecordMedia(record, {
            downloader,
            downloadThumbnails: options.downloadThumbnails,
          });
          store.setMediaSummary(downloader.stats);
        }
        store.appendRecord(record.record_type === 'reel' ? 'reels' : 'posts', record);
        for (const comment of comments) store.appendRecord('comments', comment);
        completed.push(item.url);
      } catch (error) {
        store.appendError({
          occurred_at: nowIso(),
          stage: 'extract_content',
          target_url: item.url,
          error: asError(error),
        });
      }

      store.checkpoint({
        stage: 'content',
        discovered: discovery.items.map((entry) => entry.url),
        completed,
      });
      await sleep(options.minDelayMs);
    }

    if (options.includeStories) {
      hooks.onProgress?.({ stage: 'stories' });
      try {
        const stories = await extractStories(page, {
          username: options.username,
          maxStories: options.maxStories,
          delayMs: options.minDelayMs,
        });
        for (const story of stories) {
          if (downloader) {
            await downloadRecordMedia(story, {
              downloader,
              downloadThumbnails: options.downloadThumbnails,
            });
            store.setMediaSummary(downloader.stats);
          }
          store.appendRecord('stories', story);
        }
      } catch (error) {
        store.appendError({
          occurred_at: nowIso(),
          stage: 'extract_stories',
          target_url: `https://www.instagram.com/stories/${options.username}/`,
          error: asError(error),
        });
      }
    }

    if (downloader) store.setMediaSummary(downloader.stats);
    const manifest = store.complete({
      completeness: {
        posts: discovery.capped
          ? 'limited_by_configuration'
          : (discovery.exhausted ? 'best_effort_complete' : 'best_effort_partial'),
        reels: discovery.capped
          ? 'limited_by_configuration'
          : (discovery.exhausted ? 'best_effort_complete' : 'best_effort_partial'),
        stories: options.includeStories ? 'best_effort_partial' : 'not_requested',
        comments: options.includeComments ? 'best_effort_partial' : 'not_requested',
      },
      notes: [
        ...(discovery.notes || []),
        ...(discovery.capped ? [`Discovery stopped at maxItems=${options.maxItems}.`] : []),
      ],
    });

    hooks.onProgress?.({ stage: 'complete', manifest });
    return { manifest, files: store.listFiles() };
  } catch (error) {
    const normalized = asError(error);
    if (downloader) store.setMediaSummary(downloader.stats);
    store.appendError({ occurred_at: nowIso(), stage: 'export', error: normalized });
    store.fail(normalized);
    throw Object.assign(new Error(normalized.message), {
      exportDir: store.exportDir,
      cause: error,
    });
  } finally {
    await lease?.release().catch(() => {});
  }
}
