import fs from 'node:fs';
import path from 'node:path';

import { DirectStore } from '../core/direct-store.js';
import { InboxDatabase } from '../core/inbox-database.js';
import { MediaDownloader } from '../core/media-downloader.js';
import { asError, clampInt, nowIso } from '../core/utils.js';
import { findDirectThread, normalizeDirectHistory } from './direct-adapters.js';
import { downloadDirectMessageMedia } from './media.js';
import { instagramSessionManager } from './session-manager.js';

const DIRECT_INBOX_PATH = '/api/v1/direct_v2/inbox/';

export class DirectError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DirectError';
    this.code = code;
    this.details = details;
  }
}

async function acquireDirectPage(options, dependencies, purpose) {
  if (dependencies.openContext) {
    const context = await dependencies.openContext({ profileDir: options.profileDir, headless: options.headless });
    const page = context.pages()[0] || await context.newPage();
    return { context, page, release: () => context.close().catch(() => {}) };
  }
  const manager = dependencies.sessionManager || instagramSessionManager;
  return manager.acquire({ profileDir: options.profileDir, headless: options.headless, purpose });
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
    inboxDir: path.resolve(input.inboxDir || './inbox-data'),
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

const COMPOSER_ATTACHMENT_EXTENSIONS = new Set([
  '.aac', '.flac', '.jpeg', '.jpg', '.m4a', '.mov', '.mp3', '.mp4', '.ogg', '.png', '.wav',
]);

export function validateDirectSendOptions(input = {}) {
  const rawUsername = String(input.username || '').replace(/^@/, '').trim();
  const threadId = String(input.threadId || input.thread_id || '').trim();
  if (Boolean(rawUsername) === Boolean(threadId)) {
    throw new DirectError('direct_target_invalid', 'Provide exactly one of username or threadId.');
  }
  if (threadId && !/^[a-zA-Z0-9._:-]{1,200}$/.test(threadId)) {
    throw new DirectError('direct_thread_invalid', 'threadId contains unsupported characters.');
  }
  const base = normalizeDirectOptions({
    ...input,
    username: rawUsername || 'thread.target',
    limit: 1,
    downloadMedia: false,
  });
  base.username = rawUsername || null;
  base.threadId = threadId || null;
  const replyToMessageId = String(input.replyToMessageId || input.reply_to_message_id || '').trim() || null;
  if (replyToMessageId && !/^[a-zA-Z0-9._:-]{1,200}$/.test(replyToMessageId)) {
    throw new DirectError('direct_reply_target_invalid', 'replyToMessageId contains unsupported characters.');
  }
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const gifQuery = typeof input.gifQuery === 'string' ? input.gifQuery.trim() : '';
  if (text.length > 1000) {
    throw new DirectError('direct_text_too_long', 'Instagram DM text is limited to 1,000 characters per tool call.');
  }
  if (gifQuery.length > 100) {
    throw new DirectError('direct_gif_query_too_long', 'GIF/sticker search is limited to 100 characters.');
  }

  const rawAttachments = input.attachments === undefined ? [] : input.attachments;
  if (!Array.isArray(rawAttachments)) {
    throw new DirectError('direct_invalid_attachments', 'attachments must be an array of local file paths.');
  }
  if (rawAttachments.length > 10) {
    throw new DirectError('direct_too_many_attachments', 'Instagram composer uploads are limited to 10 files per tool call.');
  }
  const maxAttachmentBytes = clampInt(
    input.maxAttachmentBytes,
    1,
    2_147_483_647,
    100 * 1024 * 1024,
  );
  const attachments = rawAttachments.map((value) => {
    const file = path.resolve(String(value));
    if (!fs.existsSync(file)) {
      throw new DirectError('direct_attachment_not_found', `Attachment does not exist: ${file}`);
    }
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new DirectError('direct_invalid_attachment', `Attachment must be a regular, non-symbolic-link file: ${file}`);
    }
    const extension = path.extname(file).toLowerCase();
    if (!COMPOSER_ATTACHMENT_EXTENSIONS.has(extension)) {
      throw new DirectError(
        'direct_unsupported_attachment',
        `Unsupported attachment type ${extension || '(none)'}. Use gifQuery for Instagram GIFs/stickers.`,
      );
    }
    if (stat.size > maxAttachmentBytes) {
      throw new DirectError(
        'direct_attachment_too_large',
        `Attachment exceeds the configured byte limit (${maxAttachmentBytes}): ${file}`,
      );
    }
    return file;
  });

  const gifIndex = clampInt(input.gifIndex, 0, 50, 0);
  if (!text && !attachments.length && !gifQuery) {
    throw new DirectError(
      'direct_message_empty',
      'Provide text, attachment, or GIF/sticker content.',
    );
  }
  return {
    ...base,
    text,
    attachments,
    gifQuery,
    gifIndex,
    maxAttachmentBytes,
    replyToMessageId,
  };
}

async function findExistingDirectThread({
  request,
  username,
  maxThreadPages = 25,
  pageSize = 50,
}) {
  let cursor = null;
  const seen = new Set();
  for (let page = 0; page < maxThreadPages; page += 1) {
    const body = validateDirectResponse(await request(DIRECT_INBOX_PATH, {
      limit: Math.min(100, pageSize),
      thread_message_limit: 1,
      ...(cursor ? { cursor } : {}),
    }), 'inbox');
    const thread = findDirectThread(body, username);
    if (thread) return thread;
    const next = body.inbox?.oldest_cursor;
    if (!body.inbox?.has_older || !next || seen.has(next)) return null;
    seen.add(next);
    cursor = next;
  }
  return null;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function openNewDirectThread(page, username) {
  const newMessage = page.locator('svg[aria-label="New message"]').first();
  if (await newMessage.count().catch(() => 0) === 0) {
    throw new DirectError('direct_composer_changed', 'Instagram’s New message control was not found.');
  }
  await newMessage.click();
  const dialog = page.getByRole('dialog');
  const search = dialog.locator('input[placeholder="Search..."]');
  await search.fill(username);
  await page.waitForTimeout(1200);

  const exact = dialog.getByText(new RegExp(`^@?${escapeRegex(username)}$`, 'i'));
  const matches = await exact.count();
  if (matches === 0) {
    throw new DirectError('direct_recipient_not_found', `Instagram did not return an exact result for @${username}.`);
  }
  if (matches > 1) {
    throw new DirectError('direct_recipient_ambiguous', `Instagram returned multiple exact results for @${username}.`);
  }
  await exact.first().click();
  const chat = dialog.getByRole('button', { name: /^chat$/i });
  if (await chat.count().catch(() => 0) > 0) await chat.click();
  else await dialog.getByText(/^chat$/i).click();
  await page.waitForURL(/\/direct\/t\//, { timeout: 15_000 });
  return { created: true, thread_id: null };
}

async function submitComposerParts(page, options, hooks = {}, parts = []) {
  if (options.text) {
    const editor = page.locator('[contenteditable="true"][role="textbox"]');
    if (await editor.count() === 0) {
      throw new DirectError('direct_composer_changed', 'Instagram’s text composer was not found.');
    }
    await editor.fill(options.text);
    await editor.press('Enter');
    await page.waitForTimeout(800);
    parts.push({ type: 'text', status: 'submitted', characters: options.text.length });
    hooks.onProgress?.({ stage: 'direct_send', part: 'text' });
  }

  if (options.attachments.length) {
    const input = page.locator('input[type="file"]');
    if (await input.count() === 0) {
      throw new DirectError('direct_composer_changed', 'Instagram’s attachment input was not found.');
    }
    const accepted = await input.getAttribute('accept');
    if (!accepted || !/\.png/i.test(accepted) || !/\.mp4/i.test(accepted)) {
      throw new DirectError('direct_composer_changed', 'Instagram’s attachment input no longer exposes the expected media support.');
    }
    await input.setInputFiles(options.attachments);
    await page.waitForTimeout(1500);
    parts.push({
      type: 'attachments',
      status: 'submitted',
      count: options.attachments.length,
      files: options.attachments.map((file) => path.basename(file)),
    });
    hooks.onProgress?.({ stage: 'direct_send', part: 'attachments' });
  }

  if (options.gifQuery) {
    const picker = page.locator('svg[aria-label="Choose a GIF or sticker"]').first();
    await picker.click();
    const search = page.locator('[role="dialog"] input[placeholder="Search stickers"]');
    await search.fill(options.gifQuery);
    await page.waitForTimeout(1000);
    const results = page.locator('[role="dialog"] [aria-label^="Send Animated Image"]');
    const count = await results.count();
    if (count <= options.gifIndex) {
      throw new DirectError(
        'direct_gif_not_found',
        `Instagram returned ${count} GIF/sticker results; index ${options.gifIndex} is unavailable.`,
      );
    }
    const selected = results.nth(options.gifIndex);
    const description = (await selected.getAttribute('aria-label') || '').slice(0, 240);
    await selected.click();
    await page.waitForTimeout(1000);
    parts.push({
      type: 'gif_or_sticker',
      status: 'submitted',
      query: options.gifQuery,
      result_index: options.gifIndex,
      selection: description || null,
    });
    hooks.onProgress?.({ stage: 'direct_send', part: 'gif_or_sticker' });
  }
  return parts;
}

async function prepareRenderedReply(page, messageId) {
  const message = page.locator(`[data-message-id="${messageId}"], [data-item-id="${messageId}"]`);
  const matches = await message.count();
  if (matches !== 1) {
    throw new DirectError(
      matches === 0 ? 'direct_reply_target_not_found' : 'direct_reply_target_ambiguous',
      `Expected one rendered message for reply target ${messageId}, found ${matches}.`,
    );
  }
  await message.hover();
  const reply = page.getByRole('button', { name: /^reply$/i });
  const replyMatches = await reply.count();
  if (replyMatches !== 1) {
    throw new DirectError('direct_composer_changed', `Expected one Reply control, found ${replyMatches}.`);
  }
  await reply.click();
}

export async function sendInstagramMessage(input, hooks = {}, dependencies = {}) {
  const options = validateDirectSendOptions(input);
  let lease;
  let parts = [];
  try {
    lease = await acquireDirectPage(options, dependencies, 'direct-send');
    const { page } = lease;
    let thread = options.threadId ? { thread_id: options.threadId } : null;
    if (!thread && dependencies.findThread) {
      thread = await dependencies.findThread({ username: options.username, page });
    } else if (!thread) {
      await page.goto('https://www.instagram.com/direct/inbox/', {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await page.waitForTimeout(1200);
      if (/\/accounts\/login/.test(page.url())) {
        throw new DirectError('instagram_auth_required', 'Instagram authentication is required. Run `npm run login`.');
      }
      const request = dependencies.request || createInstagramDirectRequest(page);
      thread = await findExistingDirectThread({
        request,
        username: options.username,
        maxThreadPages: options.maxThreadPages,
        pageSize: options.pageSize,
      });
    }

    let destination;
    if (thread?.thread_id) {
      destination = { created: false, thread_id: String(thread.thread_id) };
      await page.goto(`https://www.instagram.com/direct/t/${encodeURIComponent(thread.thread_id)}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await page.waitForTimeout(1200);
    } else {
      destination = await openNewDirectThread(page, options.username);
    }

    if (options.replyToMessageId) {
      if (dependencies.prepareReply) await dependencies.prepareReply({ page, messageId: options.replyToMessageId });
      else await prepareRenderedReply(page, options.replyToMessageId);
    }
    await submitComposerParts(page, options, hooks, parts);
    return {
      platform: 'instagram',
      recipient: options.username,
      thread_id: destination.thread_id,
      reply_to_message_id: options.replyToMessageId,
      conversation_created: destination.created,
      submitted_at: nowIso(),
      parts,
      note: 'Each returned part was submitted through Instagram’s authenticated web composer. Text, the attachment batch, and a GIF/sticker are separate message parts.',
    };
  } catch (error) {
    if (parts.length) {
      throw new DirectError(
        'direct_send_partial',
        'Instagram accepted one or more message parts before a later part failed.',
        { submitted_parts: parts, cause: error.message || String(error) },
      );
    }
    throw error;
  } finally {
    await lease?.release().catch(() => {});
  }
}

export async function captureInstagramMessages(input, hooks = {}, dependencies = {}) {
  const options = normalizeDirectOptions(input);
  const store = new DirectStore({
    rootDir: options.outputDir,
    target: options.username,
    options,
  });
  let lease;
  let inboxDatabase;
  let ownsInboxDatabase = false;
  try {
    lease = await acquireDirectPage(options, dependencies, 'direct-capture');
    const { page } = lease;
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

    inboxDatabase = dependencies.database || new InboxDatabase({ rootDir: options.inboxDir });
    ownsInboxDatabase = !dependencies.database;
    const accountId = history.thread.viewer_id
      || history.thread.participants.find((participant) => participant.is_viewer)?.platform_id
      || 'instagram-viewer';
    const viewer = history.thread.participants.find((participant) => participant.is_viewer) || {};
    inboxDatabase.upsertAccount({ account_id: accountId, ...viewer });
    const inboxUpsert = inboxDatabase.upsertConversation(history, { accountId, folder: 'primary', emitEvents: false });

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
      inbox_upsert: inboxUpsert,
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
    await lease?.release().catch(() => {});
    if (ownsInboxDatabase) inboxDatabase?.close();
  }
}
