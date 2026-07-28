import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  ExportReaderError,
  listExportFiles,
  readExportFile,
} from './core/export-reader.js';
import {
  captureInstagramMessages,
  DirectError,
  sendInstagramMessage,
} from './instagram/direct.js';
import { scrapeInstagram } from './instagram/scrape.js';

const MAX_RETAINED_JOBS = 100;

function toolResult(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

function toolError(code, message, details = {}) {
  const value = { error: { code, message, ...details } };
  return { ...toolResult(value), isError: true };
}

function readerError(error) {
  if (error instanceof ExportReaderError) {
    return toolError(error.code, error.message, error.details);
  }
  return toolError('export_read_failed', error.message || String(error));
}

function directError(error, fallbackCode = 'direct_operation_failed') {
  if (error instanceof DirectError) {
    return toolError(error.code, error.message, error.details);
  }
  return toolError(fallbackCode, error.message || String(error), {
    ...(error.exportDir ? { export_directory: error.exportDir } : {}),
  });
}

function trimJobs(jobs) {
  if (jobs.size < MAX_RETAINED_JOBS) return;
  const removable = [...jobs.values()]
    .filter((job) => job.status !== 'running')
    .sort((left, right) => left.updated_at.localeCompare(right.updated_at));
  while (jobs.size >= MAX_RETAINED_JOBS && removable.length) {
    jobs.delete(removable.shift().id);
  }
}

export function createSocialHarvestServer({
  scrape = scrapeInstagram,
  captureMessages = captureInstagramMessages,
  sendMessage = sendInstagramMessage,
} = {}) {
  const server = new McpServer({ name: 'social-harvest-mcp', version: '0.1.0' });
  const jobs = new Map();

  server.registerTool(
    'social_capabilities',
    {
      title: 'Social Harvest capabilities',
      description: 'Describe supported platforms, record types, limits and access modes.',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => toolResult({
      platforms: {
        instagram: {
          status: 'supported',
          access_modes: ['manual_authenticated_browser'],
          record_types: [
            'profile',
            'post',
            'reel',
            'carousel_media',
            'comment',
            'active_story',
            'direct_thread',
            'direct_message',
          ],
          output_formats: ['json', 'ndjson'],
          features: {
            authenticated_timeline_pagination: true,
            embedded_media_payloads: true,
            bounded_comments: true,
            active_stories_opt_in: true,
            story_view_receipt: true,
            local_media_downloads: true,
            direct_message_history: true,
            direct_message_attachment_downloads: true,
            direct_message_send: true,
            direct_message_send_types: ['text', 'local_image', 'local_video', 'local_audio', 'gif_or_sticker_search'],
          },
          limitations: [
            'Only content accessible to the configured browser session is collected.',
            'Comments and stories are bounded and may be partial.',
            'Story collection creates Instagram’s normal story-view receipt.',
            'Opening or fetching a DM conversation may create Instagram’s normal read-state behavior.',
            'DM snapshots contain private data and are excluded from Git by default.',
            'No CAPTCHA solving, block evasion, private-account bypass or password collection.',
          ],
        },
      },
    }),
  );

  server.registerTool(
    'instagram_start_export',
    {
      title: 'Start Instagram export',
      description: 'Start an authorized Instagram profile export and return a job id. Poll with social_export_status.',
      inputSchema: {
        username: z.string().trim().min(1),
        outputDir: z.string().default('./exports'),
        profileDir: z.string().default('./.playwright-profile/instagram'),
        maxItems: z.number().int().min(1).max(5000).default(30),
        maxComments: z.number().int().min(0).max(5000).default(100),
        includeComments: z.boolean().default(true),
        includeStories: z.boolean().default(false).describe(
          'When true, opens active stories and creates Instagram’s normal story-view receipt.',
        ),
        maxStories: z.number().int().min(1).max(100).default(20),
        downloadMedia: z.boolean().default(true),
        downloadThumbnails: z.boolean().default(true),
        mediaConcurrency: z.number().int().min(1).max(16).default(4),
        mediaRetries: z.number().int().min(0).max(5).default(2),
        maxMediaBytes: z.number().int().min(1024 * 1024).max(2_147_483_647).default(500 * 1024 * 1024),
        headless: z.boolean().default(true),
        minDelayMs: z.number().int().min(250).max(60_000).default(1200),
        maxScrolls: z.number().int().min(1).max(500).default(50),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      trimJobs(jobs);
      const jobId = crypto.randomUUID();
      const timestamp = new Date().toISOString();
      const job = {
        id: jobId,
        status: 'running',
        created_at: timestamp,
        updated_at: timestamp,
        progress: { stage: 'queued' },
        result: null,
        error: null,
      };
      jobs.set(jobId, job);

      Promise.resolve().then(() => scrape(args, {
        onProgress(progress) {
          job.progress = progress;
          job.updated_at = new Date().toISOString();
        },
      })).then((result) => {
        job.status = 'completed';
        job.result = result;
        job.updated_at = new Date().toISOString();
      }).catch((error) => {
        job.status = 'failed';
        job.error = { message: error.message, exportDir: error.exportDir || null };
        job.updated_at = new Date().toISOString();
      });

      return toolResult({ job_id: jobId, status: job.status });
    },
  );

  server.registerTool(
    'instagram_send_message',
    {
      title: 'Send Instagram message now',
      description: 'Immediately send content to an exact Instagram username through the authenticated web composer. Text, one local attachment batch, and one GIF/sticker selection are separate sent message parts. All provided parts are validated before sending starts.',
      inputSchema: {
        username: z.string().trim().regex(/^[a-zA-Z0-9._]{1,30}$/),
        text: z.string().max(1000).optional(),
        attachments: z.array(z.string().min(1)).max(10).default([]).describe(
          'Local JPEG, PNG, MP4, MOV, WebM, or audio file paths. Local GIF files are not accepted by the current Instagram composer; use gifQuery.',
        ),
        gifQuery: z.string().max(100).optional().describe(
          'Search Instagram’s GIF/sticker picker; choosing the indexed result sends it immediately.',
        ),
        gifIndex: z.number().int().min(0).max(50).default(0),
        maxAttachmentBytes: z.number().int().min(1).max(2_147_483_647).default(100 * 1024 * 1024),
        profileDir: z.string().default('./.playwright-profile/instagram'),
        headless: z.boolean().default(true),
        maxThreadPages: z.number().int().min(1).max(100).default(25),
        pageSize: z.number().int().min(1).max(100).default(50),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return toolResult(await sendMessage(args));
      } catch (error) {
        return directError(error, 'direct_send_failed');
      }
    },
  );

  server.registerTool(
    'instagram_get_messages',
    {
      title: 'Capture Instagram messages',
      description: 'Capture recent messages from the existing conversation with an exact Instagram username, save the full bounded history and downloadable attachments locally, and return only a small preview. This does not send a message, but Instagram may apply normal read-state behavior.',
      inputSchema: {
        username: z.string().trim().regex(/^[a-zA-Z0-9._]{1,30}$/),
        limit: z.number().int().min(1).max(1000).default(100),
        previewLimit: z.number().int().min(1).max(50).default(20),
        outputDir: z.string().default('./dm-exports'),
        profileDir: z.string().default('./.playwright-profile/instagram'),
        headless: z.boolean().default(true),
        maxThreadPages: z.number().int().min(1).max(100).default(25),
        maxMessagePages: z.number().int().min(1).max(200).default(100),
        pageSize: z.number().int().min(1).max(100).default(50),
        downloadMedia: z.boolean().default(true),
        mediaConcurrency: z.number().int().min(1).max(16).default(4),
        mediaRetries: z.number().int().min(0).max(5).default(2),
        maxMediaBytes: z.number().int().min(1024 * 1024).max(2_147_483_647).default(500 * 1024 * 1024),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return toolResult(await captureMessages(args));
      } catch (error) {
        return directError(error, 'direct_capture_failed');
      }
    },
  );

  server.registerTool(
    'social_export_status',
    {
      title: 'Get export status',
      description: 'Get the current status and progress of an export job.',
      inputSchema: { jobId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ jobId }) => {
      const job = jobs.get(jobId);
      return job
        ? toolResult(job)
        : toolError('job_not_found', 'No retained export job has this ID.', { job_id: jobId });
    },
  );

  server.registerTool(
    'social_read_export',
    {
      title: 'Read export records',
      description: 'Read a bounded JSON export or page of NDJSON records without loading an entire dataset into context.',
      inputSchema: {
        file: z.string().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(20),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ file, offset, limit }) => {
      try {
        return toolResult(await readExportFile({ file, offset, limit }));
      } catch (error) {
        return readerError(error);
      }
    },
  );

  server.registerTool(
    'social_list_export_files',
    {
      title: 'List export files',
      description: 'List files produced in a Social Harvest export directory.',
      inputSchema: { directory: z.string().min(1) },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ directory }) => {
      try {
        return toolResult(listExportFiles(directory));
      } catch (error) {
        return readerError(error);
      }
    },
  );

  return server;
}

export async function startStdioServer() {
  const server = createSocialHarvestServer();
  await server.connect(new StdioServerTransport());
  return server;
}

const entrypoint = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (entrypoint === import.meta.url) await startStdioServer();
