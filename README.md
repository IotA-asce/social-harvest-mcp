# Social Harvest MCP — downloadable MVP

A local, agent-native Instagram exporter for Claude Code, Codex, OpenCode and other MCP clients.

The MVP opens a persistent Chromium profile that **you log into manually**. It exports session-accessible profile metadata, posts, reels, captions, hashtags, mentions, best-effort comments, and optionally active stories into JSON/NDJSON files. It does not collect passwords, solve CAPTCHAs, bypass private accounts or attempt anti-bot evasion.

## MVP capabilities

- CLI and MCP server
- Manual authenticated Instagram browser session
- Profile metadata export
- Post and reel URL discovery through bounded scrolling
- Caption, timestamp, hashtags, mentions, media metadata and reported metrics where exposed
- Best-effort comment extraction with per-item limits
- Experimental active-story extraction
- JSON manifest and profile record
- NDJSON post, reel, story, comment and error streams
- Checkpoint files and explicit completeness labels
- Bounded MCP readers so large datasets do not flood model context

## Requirements

- Node.js 20 or newer
- npm
- A normal Instagram account permitted to view the requested content

## Install

```bash
npm install
npx playwright install chromium
```

## 1. Log in manually

```bash
npm run login
```

A browser opens. Log in yourself and complete any verification. Return to the terminal and press Enter after the Instagram home page appears. The session is stored under `.playwright-profile/instagram` and is excluded from Git.

## 2. Verify the installation

```bash
npm run doctor
```

## 3. Export a profile

```bash
npm run scrape -- --username nasa --max-items 20 --max-comments 50
```

To watch the browser and try active stories:

```bash
npm run scrape -- \
  --username nasa \
  --max-items 20 \
  --include-stories true \
  --headless false
```

Exports are written as:

```text
exports/
└── instagram/
    └── nasa/
        └── 2026-07-27T.../
            ├── manifest.json
            ├── profile.json
            ├── posts.ndjson
            ├── reels.ndjson
            ├── stories.ndjson
            ├── comments.ndjson
            ├── errors.ndjson
            └── checkpoint.json
```

Only files containing records are created.

## MCP server

Start it directly:

```bash
npm run mcp
```

Available tools:

- `social_capabilities`
- `instagram_start_export`
- `social_export_status`
- `social_list_export_files`
- `social_read_export`

The export tool returns immediately with a job ID. Agents should poll status and read the generated files in bounded pages.

### Claude Code

Use `examples/claude-code.json` as the MCP configuration template, replacing the absolute path.

### Codex

Copy `examples/codex.toml` into the appropriate Codex configuration and replace the absolute path.

### OpenCode

Use `examples/opencode.json` as the configuration template and replace the absolute path.

## Example agent prompt

```text
Use Social Harvest to export @nasa from Instagram. Limit it to 20 items and 50 comments per item. Poll until completion, inspect manifest.json, and summarize the first five post/reel records without loading all NDJSON into context.
```

## Data contract

Each record includes:

- `schema_version`
- `platform`
- `record_type`
- platform ID or shortcode where available
- canonical URL
- collection timestamp
- session-access mode
- normalized content and media fields
- extraction source and fingerprint
- explicit partial-completeness notes

## Important limitations

Instagram changes its pages frequently. This MVP favors JSON-LD and standard metadata, then falls back to visible DOM text. Some fields may therefore disappear until an adapter update.

“Complete” means all records discoverable in the current session up to configured limits. It does not include deleted content, expired stories, inaccessible private content, content hidden by the platform, or comments that Instagram did not load.

Stories and comments are explicitly labeled best-effort. The first production hardening step should add fixture-driven selector adapters and official API support for eligible account types.

## Test and syntax check

```bash
npm test
npm run check
```

## Safe-use policy

Use the software only for content you own, administer, have permission to collect, or may lawfully access and process. See [SECURITY.md](SECURITY.md).
