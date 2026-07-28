import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { ExportReaderError, listExportFiles, readExportFile } from './core/export-reader.js';
import { captureInstagramMessages, DirectError, sendInstagramMessage } from './instagram/direct.js';
import { InboxActionError, InstagramInboxActions } from './instagram/inbox-actions.js';
import { InboxMonitorError, InstagramInboxMonitor } from './instagram/inbox-monitor.js';
import { InboxServiceError, InstagramInboxService } from './instagram/inbox-service.js';
import { InboxSyncError } from './instagram/inbox-sync.js';
import { scrapeInstagram } from './instagram/scrape.js';
import { InstagramSessionError, instagramSessionManager } from './instagram/session-manager.js';

const MAX_RETAINED_JOBS = 100;
const INBOX_FOLDERS = ['primary', 'general', 'requests', 'system'];

function toolResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value };
}

function toolError(code, message, details = {}) {
  return { ...toolResult({ error: { code, message, ...details } }), isError: true };
}

function operationError(error, fallbackCode = 'operation_failed') {
  if (error instanceof ExportReaderError || error instanceof DirectError
    || error instanceof InboxActionError || error instanceof InboxMonitorError
    || error instanceof InboxServiceError || error instanceof InboxSyncError
    || error instanceof InstagramSessionError || error?.code) {
    return toolError(error.code || fallbackCode, error.message || String(error), error.details || {});
  }
  return toolError(fallbackCode, error.message || String(error), {
    ...(error.exportDir ? { export_directory: error.exportDir } : {}),
  });
}

function trimJobs(jobs) {
  if (jobs.size < MAX_RETAINED_JOBS) return;
  const removable = [...jobs.values()].filter((job) => job.status !== 'running')
    .sort((left, right) => left.updated_at.localeCompare(right.updated_at));
  while (jobs.size >= MAX_RETAINED_JOBS && removable.length) jobs.delete(removable.shift().id);
}

function createJob(jobs, kind, operation) {
  trimJobs(jobs);
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const job = { id, kind, status: 'running', created_at: timestamp, updated_at: timestamp,
    progress: { stage: 'queued' }, result: null, error: null };
  jobs.set(id, job);
  Promise.resolve().then(() => operation({
    onProgress(progress) { job.progress = progress; job.updated_at = new Date().toISOString(); },
  })).then((result) => {
    job.status = 'completed';
    job.result = result;
    job.updated_at = new Date().toISOString();
  }).catch((error) => {
    job.status = 'failed';
    job.error = { code: error.code || null, message: error.message || String(error),
      exportDir: error.exportDir || null, details: error.details || null };
    job.updated_at = new Date().toISOString();
  });
  return job;
}

const commonInboxFields = {
  inboxDir: z.string().default('./inbox-data'),
};

const liveSyncFields = {
  profileDir: z.string().default('./.playwright-profile/instagram'),
  headless: z.boolean().default(true),
  folders: z.array(z.enum(INBOX_FOLDERS)).min(1).max(4).default(INBOX_FOLDERS),
  maxInboxPages: z.number().int().min(1).max(100).default(10),
  maxThreads: z.number().int().min(1).max(5000).default(500),
  maxMessagePages: z.number().int().min(1).max(200).default(10),
  pageSize: z.number().int().min(1).max(100).default(50),
  downloadMedia: z.boolean().default(true),
  mediaConcurrency: z.number().int().min(1).max(16).default(4),
  mediaRetries: z.number().int().min(0).max(5).default(2),
  maxMediaBytes: z.number().int().min(1024 * 1024).max(2_147_483_647).default(500 * 1024 * 1024),
  resumeFromCursor: z.boolean().default(false),
};

export function createSocialHarvestServer({
  scrape = scrapeInstagram,
  captureMessages = captureInstagramMessages,
  sendMessage = sendInstagramMessage,
  inboxService = null,
  inboxActions = null,
  inboxMonitor = null,
  sessionManager = instagramSessionManager,
  serviceFactory = (options) => new InstagramInboxService(options),
} = {}) {
  const server = new McpServer({ name: 'social-harvest-mcp', version: '0.2.0' });
  const jobs = new Map();
  const runtimes = new Map();
  let shutdownPromise = null;

  function runtime(inboxDir = './inbox-data') {
    const key = inboxService ? 'injected' : path.resolve(inboxDir);
    if (runtimes.has(key)) return runtimes.get(key);
    const service = inboxService || serviceFactory({ inboxDir });
    const actions = inboxActions || new InstagramInboxActions({ database: service.database, sessionManager, sendMessage });
    const monitor = inboxMonitor || new InstagramInboxMonitor({ service, sessionManager });
    const value = { service, actions, monitor };
    runtimes.set(key, value);
    return value;
  }

  async function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      for (const value of runtimes.values()) {
        await value.monitor?.stop?.().catch(() => {});
        await value.service?.close?.();
      }
      await sessionManager?.close?.();
    })();
    return shutdownPromise;
  }

  server.registerTool('social_capabilities', {
    title: 'Social Harvest capabilities',
    description: 'Describe supported platforms, record types, limits and access modes.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async () => toolResult({
    platforms: { instagram: {
      status: 'supported', access_modes: ['manual_authenticated_browser'],
      record_types: ['profile', 'post', 'reel', 'carousel_media', 'comment', 'active_story',
        'direct_thread', 'direct_message', 'direct_attachment', 'direct_event'],
      output_formats: ['json', 'ndjson', 'sqlite', 'content_addressed_media'],
      features: {
        authenticated_timeline_pagination: true, embedded_media_payloads: true,
        bounded_comments: true, active_stories_opt_in: true, story_view_receipt: true,
        local_media_downloads: true, direct_message_history: true,
        direct_message_attachment_downloads: true, direct_message_send: true,
        direct_message_send_types: ['text', 'local_image', 'local_video', 'local_audio', 'gif_or_sticker_search'],
        inbox_folders: INBOX_FOLDERS, group_threads: true, message_requests: true,
        full_text_search: true, incremental_sync: true, adaptive_monitor: true,
        durable_event_queue: true, replies: true, reactions: true, read_state: true,
      },
      limitations: [
        'Only content accessible to the configured browser session is collected.',
        'Instagram browser endpoints and rendered controls can change without notice.',
        'Opening or fetching a DM conversation may create Instagram’s normal read-state behavior.',
        'Inbox SQLite and media files are plaintext private data protected by local filesystem permissions.',
        'The monitor is manually started and never automatically resumes after process restart or an authentication pause.',
        'No CAPTCHA solving, block evasion, private-account bypass or password collection.',
      ],
    } },
  }));

  server.registerTool('instagram_start_export', {
    title: 'Start Instagram export',
    description: 'Start an authorized Instagram profile export and return a job ID.',
    inputSchema: {
      username: z.string().trim().min(1), outputDir: z.string().default('./exports'),
      profileDir: z.string().default('./.playwright-profile/instagram'),
      maxItems: z.number().int().min(1).max(5000).default(30),
      maxComments: z.number().int().min(0).max(5000).default(100),
      includeComments: z.boolean().default(true), includeStories: z.boolean().default(false),
      maxStories: z.number().int().min(1).max(100).default(20), downloadMedia: z.boolean().default(true),
      downloadThumbnails: z.boolean().default(true), mediaConcurrency: z.number().int().min(1).max(16).default(4),
      mediaRetries: z.number().int().min(0).max(5).default(2),
      maxMediaBytes: z.number().int().min(1024 * 1024).max(2_147_483_647).default(500 * 1024 * 1024),
      headless: z.boolean().default(true), minDelayMs: z.number().int().min(250).max(60_000).default(1200),
      maxScrolls: z.number().int().min(1).max(500).default(50),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    const job = createJob(jobs, 'instagram_export', (hooks) => scrape(args, hooks));
    return toolResult({ job_id: job.id, status: job.status, kind: job.kind });
  });

  server.registerTool('instagram_start_inbox_sync', {
    title: 'Start Instagram inbox sync',
    description: 'Start a bounded synchronization of all selected Instagram inbox folders into local SQLite and media storage.',
    inputSchema: { ...commonInboxFields, ...liveSyncFields },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    const job = createJob(jobs, 'instagram_inbox_sync', (hooks) => runtime(args.inboxDir).service.sync(args, hooks));
    return toolResult({ job_id: job.id, status: job.status, kind: job.kind });
  });

  const jobStatusHandler = async ({ jobId }) => {
    const job = jobs.get(jobId);
    return job ? toolResult(job) : toolError('job_not_found', 'No retained job has this ID.', { job_id: jobId });
  };
  server.registerTool('social_job_status', {
    title: 'Get Social Harvest job status', description: 'Get current status and progress for any retained job.',
    inputSchema: { jobId: z.string().uuid() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, jobStatusHandler);
  server.registerTool('social_export_status', {
    title: 'Get export status', description: 'Compatibility alias for social_job_status.',
    inputSchema: { jobId: z.string().uuid() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, jobStatusHandler);

  server.registerTool('instagram_send_message', {
    title: 'Send Instagram message now',
    description: 'Immediately send text, local attachments, or a GIF/sticker to exactly one username or synchronized thread; optionally reply to a stable message ID.',
    inputSchema: {
      username: z.string().trim().regex(/^[a-zA-Z0-9._]{1,30}$/).optional(),
      threadId: z.string().trim().min(1).max(200).optional(),
      replyToMessageId: z.string().trim().min(1).max(200).optional(),
      text: z.string().max(1000).optional(), attachments: z.array(z.string().min(1)).max(10).default([]),
      gifQuery: z.string().max(100).optional(), gifIndex: z.number().int().min(0).max(50).default(0),
      clientRequestId: z.string().trim().min(1).max(200).optional(),
      maxAttachmentBytes: z.number().int().min(1).max(2_147_483_647).default(100 * 1024 * 1024),
      ...commonInboxFields,
      profileDir: z.string().default('./.playwright-profile/instagram'), headless: z.boolean().default(true),
      maxThreadPages: z.number().int().min(1).max(100).default(25), pageSize: z.number().int().min(1).max(100).default(50),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    try { return toolResult(await runtime(args.inboxDir).actions.send(args)); }
    catch (error) { return operationError(error, 'direct_send_failed'); }
  });

  server.registerTool('instagram_get_messages', {
    title: 'Capture Instagram messages',
    description: 'Preserve the compatible bounded username snapshot while also indexing its history in the local inbox database.',
    inputSchema: {
      username: z.string().trim().regex(/^[a-zA-Z0-9._]{1,30}$/), limit: z.number().int().min(1).max(1000).default(100),
      previewLimit: z.number().int().min(1).max(50).default(20), outputDir: z.string().default('./dm-exports'),
      ...commonInboxFields,
      profileDir: z.string().default('./.playwright-profile/instagram'), headless: z.boolean().default(true),
      maxThreadPages: z.number().int().min(1).max(100).default(25), maxMessagePages: z.number().int().min(1).max(200).default(100),
      pageSize: z.number().int().min(1).max(100).default(50), downloadMedia: z.boolean().default(true),
      mediaConcurrency: z.number().int().min(1).max(16).default(4), mediaRetries: z.number().int().min(0).max(5).default(2),
      maxMediaBytes: z.number().int().min(1024 * 1024).max(2_147_483_647).default(500 * 1024 * 1024),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    try { return toolResult(await captureMessages(args)); }
    catch (error) { return operationError(error, 'direct_capture_failed'); }
  });

  server.registerTool('instagram_list_conversations', {
    title: 'List synchronized Instagram conversations',
    description: 'List bounded local conversations filtered by folder, unread state, group state, request state, participant, or date.',
    inputSchema: { ...commonInboxFields, folder: z.enum(INBOX_FOLDERS).optional(), unread: z.boolean().optional(),
      group: z.boolean().optional(), pending: z.boolean().optional(), participant: z.string().optional(),
      before: z.string().optional(), after: z.string().optional(), limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0) },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try { return toolResult(runtime(args.inboxDir).service.listConversations(args)); }
    catch (error) { return operationError(error, 'conversation_list_failed'); }
  });

  server.registerTool('instagram_get_conversation', {
    title: 'Get synchronized Instagram conversation',
    description: 'Read a bounded local conversation by stable thread ID, with optional live refresh first.',
    inputSchema: { ...commonInboxFields, threadId: z.string().min(1).max(200), limit: z.number().int().min(1).max(1000).default(100),
      before: z.string().optional(), after: z.string().optional(), liveRefresh: z.boolean().default(false),
      profileDir: z.string().default('./.playwright-profile/instagram'), headless: z.boolean().default(true) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    try {
      const service = runtime(args.inboxDir).service;
      if (args.liveRefresh) await service.sync({ ...args, maxInboxPages: 1, maxMessagePages: 2 });
      return toolResult(service.getConversation(args.threadId, args));
    } catch (error) { return operationError(error, 'conversation_read_failed'); }
  });

  server.registerTool('instagram_search_messages', {
    title: 'Search synchronized Instagram messages',
    description: 'Run bounded SQLite FTS5 search with optional conversation, folder, sender, and date filters.',
    inputSchema: { ...commonInboxFields, query: z.string().trim().min(1).max(1000), threadId: z.string().optional(),
      folder: z.enum(INBOX_FOLDERS).optional(), sender: z.string().optional(), before: z.string().optional(), after: z.string().optional(),
      limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0) },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try { return toolResult(runtime(args.inboxDir).service.searchMessages(args)); }
    catch (error) { return operationError(error, 'message_search_failed'); }
  });

  server.registerTool('instagram_set_message_reaction', {
    title: 'Set or remove Instagram message reaction',
    description: 'Immediately set an emoji reaction; pass emoji=null to remove the viewer reaction.',
    inputSchema: { ...commonInboxFields, threadId: z.string().min(1).max(200), messageId: z.string().min(1).max(200),
      emoji: z.string().min(1).max(32).nullable(), clientRequestId: z.string().min(1).max(200).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    try { return toolResult(await runtime(args.inboxDir).actions.setReaction(args)); }
    catch (error) { return operationError(error, 'reaction_failed'); }
  });

  server.registerTool('instagram_set_conversation_state', {
    title: 'Set Instagram conversation read state',
    description: 'Immediately mark a stable Instagram thread read or unread.',
    inputSchema: { ...commonInboxFields, threadId: z.string().min(1).max(200), state: z.enum(['read', 'unread']),
      clientRequestId: z.string().min(1).max(200).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    try { return toolResult(await runtime(args.inboxDir).actions.setConversationState(args)); }
    catch (error) { return operationError(error, 'conversation_state_failed'); }
  });

  server.registerTool('instagram_handle_message_request', {
    title: 'Accept or decline Instagram message request',
    description: 'Immediately accept or decline a message request by stable thread ID.',
    inputSchema: { ...commonInboxFields, threadId: z.string().min(1).max(200), action: z.enum(['accept', 'decline']),
      clientRequestId: z.string().min(1).max(200).optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    try { return toolResult(await runtime(args.inboxDir).actions.handleRequest(args)); }
    catch (error) { return operationError(error, 'message_request_failed'); }
  });

  server.registerTool('instagram_start_inbox_monitor', {
    title: 'Start Instagram inbox monitor',
    description: 'Manually start adaptive inbox polling. The monitor is process-local and never auto-resumes.',
    inputSchema: { ...commonInboxFields, profileDir: z.string().default('./.playwright-profile/instagram'),
      headless: z.boolean().default(true), intervalMs: z.number().int().min(5000).max(900000).default(60000),
      folders: z.array(z.enum(INBOX_FOLDERS)).min(1).max(4).default(INBOX_FOLDERS),
      downloadMedia: z.boolean().default(true) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    try { return toolResult(await runtime(args.inboxDir).monitor.start(args)); }
    catch (error) { return operationError(error, 'monitor_start_failed'); }
  });
  server.registerTool('instagram_inbox_monitor_status', {
    title: 'Get Instagram inbox monitor status', description: 'Read process-local monitor state and scheduling details.',
    inputSchema: { ...commonInboxFields },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => toolResult(runtime(args.inboxDir).monitor.status()));
  server.registerTool('instagram_stop_inbox_monitor', {
    title: 'Stop Instagram inbox monitor', description: 'Stop polling and release the monitor-held browser session.',
    inputSchema: { ...commonInboxFields },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try { return toolResult(await runtime(args.inboxDir).monitor.stop()); }
    catch (error) { return operationError(error, 'monitor_stop_failed'); }
  });

  server.registerTool('instagram_list_inbox_events', {
    title: 'List Instagram inbox events', description: 'Read bounded durable local inbox events; events remain until acknowledged or purged.',
    inputSchema: { ...commonInboxFields, acknowledged: z.boolean().nullable().default(false),
      afterEventId: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(500).default(100) },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try { return toolResult(runtime(args.inboxDir).service.listEvents(args)); }
    catch (error) { return operationError(error, 'event_list_failed'); }
  });
  server.registerTool('instagram_ack_inbox_events', {
    title: 'Acknowledge Instagram inbox events',
    description: 'Acknowledge selected durable local events or all events through a stable event ID; this changes no Instagram state.',
    inputSchema: { ...commonInboxFields, eventIds: z.array(z.number().int().positive()).max(500).optional(),
      throughEventId: z.number().int().positive().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try { return toolResult(runtime(args.inboxDir).service.acknowledgeEvents(args)); }
    catch (error) { return operationError(error, 'event_ack_failed'); }
  });

  server.registerTool('instagram_purge_inbox_data', {
    title: 'Purge synchronized Instagram inbox data',
    description: 'Permanently delete a selected thread or messages before a timestamp and garbage-collect unreferenced local media. Requires confirm=true.',
    inputSchema: { ...commonInboxFields, threadId: z.string().min(1).max(200).optional(), before: z.string().optional(),
      includeMedia: z.boolean().default(true), confirm: z.literal(true) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try { return toolResult(runtime(args.inboxDir).service.purge(args)); }
    catch (error) { return operationError(error, 'inbox_purge_failed'); }
  });

  server.registerTool('social_read_export', {
    title: 'Read export records', description: 'Read a bounded JSON export or page of NDJSON records.',
    inputSchema: { file: z.string().min(1), offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(20) },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ file, offset, limit }) => {
    try { return toolResult(await readExportFile({ file, offset, limit })); }
    catch (error) { return operationError(error, 'export_read_failed'); }
  });
  server.registerTool('social_list_export_files', {
    title: 'List export files', description: 'List files produced in a Social Harvest export directory.',
    inputSchema: { directory: z.string().min(1) },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ directory }) => {
    try { return toolResult(listExportFiles(directory)); }
    catch (error) { return operationError(error, 'export_list_failed'); }
  });

  const sdkClose = server.close.bind(server);
  server.shutdown = shutdown;
  server.close = async () => {
    await shutdown();
    return sdkClose();
  };
  return server;
}

export async function startStdioServer() {
  const server = createSocialHarvestServer();
  const transport = new StdioServerTransport();
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await server.close();
  };
  const onSignal = () => { close().catch(() => {}); };
  transport.onclose = () => { close().catch(() => {}); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  await server.connect(transport);
  return server;
}

const entrypoint = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (entrypoint === import.meta.url) await startStdioServer();
