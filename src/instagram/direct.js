import path from 'node:path';

import { DirectStore } from '../core/direct-store.js';
import { MediaDownloader } from '../core/media-downloader.js';
import { asError, clampInt } from '../core/utils.js';
import { findDirectThread, normalizeDirectHistory } from './direct-adapters.js';
import { downloadDirectMessageMedia } from './media.js';
import { openInstagramContext } from './session.js';

const DIRECT_INBOX_PATH = '/api/v1/direct_v2/inbox/';

export class DirectError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DirectError';
    this.code = code;
    this.details = details;
  }
}

export function normalizeDirectOptions(input = {}) {
  const username = String(input.username || '').replace(/^@/, '').trim();
  if (!/^[a-zA-Z0-9._]{1,30}$/.test(username)) {
    throw new DirectError(
      'invalid_username',
      'A valid Instagram username is required (letters, numbers, periods, and underscores).',
    );
  }
  return {
    username,
    outputDir: path.resolve(input.outputDir || './dm-exports'),
    profileDir: path.resolve(input.profileDir || './.playwright-profile/instagram'),
    headless: input.headless !== false,
    limit: clampInt(input.limit, 1, 1000, 100),
    previewLimit: clampInt(input.previewLimit, 1, 50, 20),
    maxThreadPages: clampInt(input.maxThreadPages, 1, 100, 25),
    maxMessagePages: clampInt(input.maxMessagePages, 1, 200, 100),
    pageSize: clampInt(input.pageSize, 1, 100, 50),
    downloadMedia: input.downloadMedia !== false,
    mediaConcurrency: clampInt(input.mediaConcurrency, 1, 16, 4),
    mediaRetries: clampInt(input.mediaRetries, 0, 5, 2),
    maxMediaBytes: clampInt(input.maxMediaBytes, 1024 * 1024, 2_147_483_647, 500 * 1024 * 1024),
  };
}

function validateDirectResponse(body, operation) {
  if (!body || typeof body !== 'object') {
    throw new DirectError('direct_invalid_response', `Instagram returned an invalid ${operation} response.`);
  }
  if (body.status && body.status !== 'ok') {
    throw new DirectError(
      'direct_request_failed',
      `Instagram rejected the ${operation} request.`,
      { response_status: body.status },
    );
  }
  return body;
}

export async function fetchDirectConversation({
  request,
  username,
  limit = 100,
  maxThreadPages = 25,
  maxMessagePages = 100,
  pageSize = 50,
  onProgress = null,
}) {
  let thread = null;
  let viewer = null;
  let inboxCursor = null;
  const seenInboxCursors = new Set();
  let scannedThreadPages = 0;

  for (let page = 0; page < maxThreadPages; page += 1) {
    const body = validateDirectResponse(await request(DIRECT_INBOX_PATH, {
      limit: Math.min(100, pageSize),
      thread_message_limit: 1,
      ...(inboxCursor ? { cursor: inboxCursor } : {}),
    }), 'inbox');
    scannedThreadPages += 1;
    viewer ||= body.viewer || null;
    thread = findDirectThread(body, username);
    onProgress?.({ stage: 'direct_inbox', page: scannedThreadPages, found: Boolean(thread) });
    if (thread) break;

    const nextCursor = body.inbox?.oldest_cursor;
    if (!body.inbox?.has_older || !nextCursor || seenInboxCursors.has(nextCursor)) break;
    seenInboxCursors.add(nextCursor);
    inboxCursor = nextCursor;
  }

  if (!thread) {
    throw new DirectError(
      'direct_thread_not_found',
      `No existing Instagram conversation with @${username} was found within the configured inbox scan.`,
      { username, scanned_thread_pages: scannedThreadPages },
    );
  }

  const threadId = String(thread.thread_id || '');
  if (!threadId) {
    throw new DirectError('direct_thread_invalid', 'The matched Instagram conversation has no thread ID.');
  }
  const items = new Map();
  let detail = { ...thread };
  let messageCursor = null;
  const seenMessageCursors = new Set();
  let scannedMessagePages = 0;

  for (let page = 0; page < maxMessagePages && items.size < limit; page += 1) {
    const body = validateDirectResponse(await request(
      `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/`,
      {
        limit: Math.min(100, pageSize, Math.max(1, limit - items.size)),
        ...(messageCursor ? { cursor: messageCursor } : {}),
      },
    ), 'thread history');
    const pageThread = body.thread;
    if (!pageThread || !Array.isArray(pageThread.items)) {
      throw new DirectError('direct_invalid_response', 'Instagram returned no message items for the matched thread.');
    }
    scannedMessagePages += 1;
    detail = {
      ...detail,
      ...pageThread,
      users: pageThread.users?.length ? pageThread.users : detail.users,
    };
    for (const item of pageThread.items) {
      const id = item?.item_id ?? item?.message_id;
      if (id !== null && id !== undefined && !items.has(String(id))) items.set(String(id), item);
    }
    onProgress?.({ stage: 'direct_messages', page: scannedMessagePages, messages: items.size });

    const nextCursor = pageThread.oldest_cursor;
    if (!pageThread.has_older || !nextCursor || seenMessageCursors.has(nextCursor)) break;
    seenMessageCursors.add(nextCursor);
    messageCursor = nextCursor;
  }

  const normalized = normalizeDirectHistory({ ...detail, items: [...items.values()] }, {
    viewer,
    targetUsername: username,
    limit,
  });
  return {
    ...normalized,
    scanned_thread_pages: scannedThreadPages,
    scanned_message_pages: scannedMessagePages,
    limited_by_configuration: normalized.messages.length >= limit && normalized.page_info.has_older,
  };
}

export function createInstagramDirectRequest(page) {
  return async (pathname, params = {}) => {
    const result = await page.evaluate(async ({ requestPath, requestParams }) => {
      const url = new URL(requestPath, location.origin);
      for (const [key, value] of Object.entries(requestParams)) {
        if (value !== null && value !== undefined) url.searchParams.set(key, String(value));
      }
      const response = await fetch(url, {
        credentials: 'include',
        headers: { 'x-ig-app-id': '936619743392459' },
      });
      let body = null;
      try { body = await response.json(); } catch {}
      return { ok: response.ok, status: response.status, body };
    }, { requestPath: pathname, requestParams: params });

    if (result.status === 401 || result.status === 403) {
      throw new DirectError('instagram_auth_required', 'Instagram authentication is required. Run `npm run login`.');
    }
    if (!result.ok) {
      throw new DirectError(
        'direct_http_error',
        `Instagram direct request failed with HTTP ${result.status}.`,
        { http_status: result.status },
      );
    }
    return result.body;
  };
}

export async function captureInstagramMessages(input, hooks = {}, dependencies = {}) {
  const options = normalizeDirectOptions(input);
  const store = new DirectStore({
    rootDir: options.outputDir,
    target: options.username,
    options,
  });
  const openContext = dependencies.openContext || openInstagramContext;
  let context;
  try {
    context = await openContext({ profileDir: options.profileDir, headless: options.headless });
    const page = context.pages()[0] || await context.newPage();
    await page.goto('https://www.instagram.com/direct/inbox/', {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    await page.waitForTimeout(1500);
    if (/\/accounts\/login/.test(page.url())) {
      throw new DirectError('instagram_auth_required', 'Instagram authentication is required. Run `npm run login`.');
    }

    const request = dependencies.request || createInstagramDirectRequest(page);
    const history = await fetchDirectConversation({
      request,
      username: options.username,
      limit: options.limit,
      maxThreadPages: options.maxThreadPages,
      maxMessagePages: options.maxMessagePages,
      pageSize: options.pageSize,
      onProgress: hooks.onProgress,
    });

    let downloader = null;
    if (options.downloadMedia) {
      downloader = new MediaDownloader({
        rootDir: store.directory,
        concurrency: options.mediaConcurrency,
        retries: options.mediaRetries,
        maxBytes: options.maxMediaBytes,
      });
      for (let index = 0; index < history.messages.length; index += 1) {
        await downloadDirectMessageMedia(history.messages[index], { downloader });
        hooks.onProgress?.({
          stage: 'direct_media',
          current: index + 1,
          total: history.messages.length,
        });
      }
    }

    store.writeHistory(history);
    const manifest = store.complete({
      media: downloader?.stats || null,
      notes: history.limited_by_configuration
        ? [`Message history stopped at limit=${options.limit}.`]
        : [],
    });
    const preview = history.messages.slice(-options.previewLimit);
    return {
      manifest,
      thread: history.thread,
      messages: preview,
      messages_returned: preview.length,
      messages_saved: history.messages.length,
      limited_by_configuration: history.limited_by_configuration,
      scanned_thread_pages: history.scanned_thread_pages,
      scanned_message_pages: history.scanned_message_pages,
      files: store.listFiles(),
    };
  } catch (error) {
    const normalized = asError(error);
    store.appendError({
      stage: 'direct_capture',
      error: normalized,
      ...(error instanceof DirectError ? { code: error.code, details: error.details } : {}),
    });
    store.fail(normalized);
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      exportDir: store.directory,
    });
  } finally {
    await context?.close().catch(() => {});
  }
}

