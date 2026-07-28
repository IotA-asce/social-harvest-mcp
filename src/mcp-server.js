import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { scrapeInstagram } from './instagram/scrape.js';

const server = new McpServer({
  name: 'social-harvest-mcp',
  version: '0.1.0',
});

const jobs = new Map();

function text(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

server.tool(
  'social_capabilities',
  'Describe supported platforms, record types, limits and access modes.',
  {},
  async () => text({
    platforms: {
      instagram: {
        access_modes: ['manual_authenticated_browser'],
        record_types: ['profile', 'post', 'reel', 'comment', 'active_story_experimental'],
        output_formats: ['json', 'ndjson'],
        limitations: [
          'Only content accessible to the configured browser session is collected.',
          'Comments and stories are best-effort and may be partial.',
          'No CAPTCHA solving, block evasion, private-account bypass or password collection.',
        ],
      },
    },
  }),
);

server.tool(
  'instagram_start_export',
  'Start an authorized Instagram profile export and return a job id. Poll with social_export_status.',
  {
    username: z.string().min(1),
    outputDir: z.string().default('./exports'),
    profileDir: z.string().default('./.playwright-profile/instagram'),
    maxItems: z.number().int().min(1).max(5000).default(30),
    maxComments: z.number().int().min(0).max(5000).default(100),
    includeComments: z.boolean().default(true),
    includeStories: z.boolean().default(false),
    maxStories: z.number().int().min(1).max(100).default(20),
    headless: z.boolean().default(true),
    minDelayMs: z.number().int().min(250).max(60000).default(1200),
  },
  async (args) => {
    const jobId = crypto.randomUUID();
    const job = {
      id: jobId,
      status: 'running',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      progress: { stage: 'queued' },
      result: null,
      error: null,
    };
    jobs.set(jobId, job);

    scrapeInstagram(args, {
      onProgress(progress) {
        job.progress = progress;
        job.updated_at = new Date().toISOString();
      },
    }).then((result) => {
      job.status = 'completed';
      job.result = result;
      job.updated_at = new Date().toISOString();
    }).catch((error) => {
      job.status = 'failed';
      job.error = { message: error.message, exportDir: error.exportDir || null };
      job.updated_at = new Date().toISOString();
    });

    return text({ job_id: jobId, status: job.status });
  },
);

server.tool(
  'social_export_status',
  'Get the current status and progress of an export job.',
  { jobId: z.string().uuid() },
  async ({ jobId }) => {
    const job = jobs.get(jobId);
    return job ? text(job) : text({ error: 'job_not_found', job_id: jobId });
  },
);

server.tool(
  'social_read_export',
  'Read bounded records from a JSON or NDJSON export file. Use this instead of loading large datasets into model context.',
  {
    file: z.string().min(1),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(20),
  },
  async ({ file, offset, limit }) => {
    const resolved = path.resolve(file);
    if (!fs.existsSync(resolved)) return text({ error: 'file_not_found', file: resolved });
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return text({ error: 'not_a_file', file: resolved });

    if (resolved.endsWith('.json')) {
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      return text({ file: resolved, data: parsed });
    }

    const lines = fs.readFileSync(resolved, 'utf8').split(/\r?\n/).filter(Boolean);
    const selected = lines.slice(offset, offset + limit).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        return { _parse_error: true, _line: offset + index + 1, raw: line };
      }
    });
    return text({
      file: resolved,
      offset,
      limit,
      returned: selected.length,
      total_records: lines.length,
      next_offset: offset + selected.length < lines.length ? offset + selected.length : null,
      records: selected,
    });
  },
);

server.tool(
  'social_list_export_files',
  'List files produced in a Social Harvest export directory.',
  { directory: z.string().min(1) },
  async ({ directory }) => {
    const resolved = path.resolve(directory);
    if (!fs.existsSync(resolved)) return text({ error: 'directory_not_found', directory: resolved });
    const files = fs.readdirSync(resolved).map((name) => {
      const file = path.join(resolved, name);
      const stat = fs.statSync(file);
      return { name, file, type: stat.isDirectory() ? 'directory' : 'file', size_bytes: stat.size };
    });
    return text({ directory: resolved, files });
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
