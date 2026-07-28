#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { openInstagramContext, isLoggedIn } from './instagram/session.js';
import { scrapeInstagram } from './instagram/scrape.js';
import { downloadExportMedia } from './instagram/media.js';
import { parseBoolean } from './core/utils.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const [rawKey, inline] = token.slice(2).split('=', 2);
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (inline !== undefined) {
      args[key] = inline;
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      args[key] = argv[++i];
    } else {
      args[key] = true;
    }
  }
  return args;
}

function printHelp() {
  console.log(`Social Harvest MCP v0.1.0\n\nCommands:\n  login              Open a persistent browser and log in manually\n  scrape             Export an Instagram profile and local media\n  download-media     Backfill local media into an existing export\n  doctor             Check local prerequisites and session state\n\nScrape options:\n  --username NAME              Required Instagram username\n  --output-dir PATH            Default: ./exports\n  --profile-dir PATH           Default: ./.playwright-profile/instagram\n  --max-items N                Default: 30\n  --max-comments N             Default: 100 per item\n  --include-comments BOOL      Default: true\n  --include-stories BOOL       Experimental; default: false\n  --max-stories N              Default: 20\n  --download-media BOOL        Default: true\n  --download-thumbnails BOOL   Default: true\n  --media-concurrency N        Default: 4\n  --media-retries N            Default: 2\n  --max-media-bytes N          Per-file limit; default: 524288000\n  --headless BOOL              Default: true\n  --min-delay-ms N             Default: 1200\n\nBackfill options:\n  --export-dir PATH            Required existing export run directory\n  --download-thumbnails BOOL   Default: true\n  --media-concurrency N        Default: 4\n\nExamples:\n  npm run login\n  npm run scrape -- --username nasa --max-items 20\n  npm run download-media -- --export-dir ./exports/instagram/nasa/RUN\n  node src/cli.js scrape --username nasa --include-stories true --headless false\n`);
}

async function login(args) {
  const profileDir = path.resolve(args.profileDir || './.playwright-profile/instagram');
  const context = await openInstagramContext({ profileDir, headless: false });
  const page = context.pages()[0] || await context.newPage();
  await page.goto('https://www.instagram.com/accounts/login/', {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });

  console.log(`\nBrowser profile: ${profileDir}`);
  console.log('Log in to Instagram in the opened browser. Complete any verification yourself.');
  const rl = readline.createInterface({ input, output });
  await rl.question('After the Instagram home page is visible, press Enter here... ');
  rl.close();

  const ok = await isLoggedIn(page);
  await context.close();
  if (!ok) throw new Error('Instagram session does not appear to be logged in.');
  console.log('Session saved successfully.');
}

async function doctor(args) {
  const profileDir = path.resolve(args.profileDir || './.playwright-profile/instagram');
  const checks = [];
  checks.push({ name: 'Node.js >= 20', ok: Number(process.versions.node.split('.')[0]) >= 20, value: process.version });
  checks.push({ name: 'Profile directory', ok: fs.existsSync(profileDir), value: profileDir });

  let context;
  try {
    context = await openInstagramContext({ profileDir, headless: true });
    const page = context.pages()[0] || await context.newPage();
    const loggedIn = await isLoggedIn(page);
    checks.push({ name: 'Instagram session', ok: loggedIn, value: loggedIn ? 'logged in' : 'not logged in' });
  } catch (error) {
    checks.push({ name: 'Playwright Chromium', ok: false, value: error.message });
  } finally {
    await context?.close().catch(() => {});
  }

  for (const check of checks) {
    console.log(`${check.ok ? '✓' : '✗'} ${check.name}: ${check.value}`);
  }
  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

async function scrape(args) {
  const result = await scrapeInstagram({
    username: args.username,
    outputDir: args.outputDir,
    profileDir: args.profileDir,
    maxItems: args.maxItems,
    maxComments: args.maxComments,
    includeComments: parseBoolean(args.includeComments, true),
    includeStories: parseBoolean(args.includeStories, false),
    maxStories: args.maxStories,
    downloadMedia: parseBoolean(args.downloadMedia, true),
    downloadThumbnails: parseBoolean(args.downloadThumbnails, true),
    mediaConcurrency: args.mediaConcurrency,
    mediaRetries: args.mediaRetries,
    maxMediaBytes: args.maxMediaBytes,
    headless: parseBoolean(args.headless, true),
    minDelayMs: args.minDelayMs,
    maxScrolls: args.maxScrolls,
  }, {
    onProgress(event) {
      if (event.stage === 'discover') {
        process.stderr.write(`\rDiscovered ${event.discovered} content URLs...`);
      } else if (event.stage === 'extract') {
        process.stderr.write(`\n[${event.current}/${event.total}] ${event.url}`);
      } else if (event.stage === 'stories') {
        process.stderr.write('\nCollecting active stories (experimental)...');
      } else if (event.stage === 'download_media') {
        process.stderr.write('\nDownloading media locally...');
      }
    },
  });

  process.stderr.write('\n');
  console.log(JSON.stringify(result, null, 2));
}

async function downloadMedia(args) {
  if (!args.exportDir) throw new Error('--export-dir is required');
  const result = await downloadExportMedia({
    exportDir: args.exportDir,
    downloadThumbnails: parseBoolean(args.downloadThumbnails, true),
    concurrency: args.mediaConcurrency,
    retries: args.mediaRetries,
    maxBytes: args.maxMediaBytes,
    onProgress(event) {
      process.stderr.write(`\rDownloading ${event.file}${event.record ? ` (${event.record})` : ''}...`);
    },
  });
  process.stderr.write('\n');
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || ['help', '--help', '-h'].includes(command)) {
    printHelp();
    return;
  }

  if (command === 'login') return login(args);
  if (command === 'doctor') return doctor(args);
  if (command === 'scrape') return scrape(args);
  if (command === 'download-media') return downloadMedia(args);
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`\nError: ${error.message}`);
  if (error.exportDir) console.error(`Partial export: ${error.exportDir}`);
  process.exitCode = 1;
});
