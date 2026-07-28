# Social Harvest MCP

A local, agent-native Instagram exporter and direct-message integration for Claude Code, Codex, OpenCode and other MCP clients.

The project opens a persistent Chromium profile that **you log into manually**. It exports session-accessible profile metadata, posts, reels, captions, hashtags, mentions, best-effort comments, optionally active stories, and all referenced media files. It can also capture bounded DM history with local attachments and explicitly send text, local media, or a GIF/sticker through Instagram’s web composer. It does not collect passwords, solve CAPTCHAs, bypass private accounts or attempt anti-bot evasion.

## MVP capabilities

- CLI and MCP server
- Manual authenticated Instagram browser session
- Profile metadata export
- Post and reel discovery through bounded authenticated timeline pagination, with a DOM fallback
- Caption, timestamp, hashtags, mentions, media metadata and reported metrics where exposed
- Streaming local downloads for profile images, post/reel/carousel/story media, and video thumbnails
- Resumable media backfill with relative paths, MIME types, byte sizes, and SHA-256 hashes
- Best-effort comment and reply extraction from stable comment permalinks with per-item limits
- Experimental active-story extraction
- Exact-username DM history capture with cursor pagination and private local snapshots
- Local DM attachment downloads for image, video, audio, and animated media exposed by Instagram
- Explicit immediate sending for text, local image/video/audio batches, and GIF/sticker search results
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

Media downloading is enabled by default. Each normalized asset retains its remote URL and receives a `local.source` record; videos also receive `local.thumbnail` when a thumbnail is exposed. Each local record includes `path`, `content_type`, `size_bytes`, and `sha256`.

To watch the browser and try active stories:

```bash
npm run scrape -- \
  --username nasa \
  --max-items 20 \
  --include-stories true \
  --headless false
```

Story export opens each requested active story in the authenticated account. Instagram therefore creates the same story-view receipt as normal viewing, and the story owner may see the authenticated account in their viewer list. Stories remain disabled by default.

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
            ├── checkpoint.json
            └── media/
                ├── profile/
                ├── posts/
                ├── reels/
                └── stories/
```

Only files containing records are created.

To resume or add media to an older export:

```bash
npm run download-media -- --export-dir ./exports/instagram/nasa/2026-07-28T...
```

The backfill rewrites each JSON/NDJSON file through a temporary sibling and atomically replaces it after that file is complete. Existing deterministic media files are hashed and reused.

## MCP server

Start it directly:

```bash
npm run mcp
```

Available tools:

- `social_capabilities`
- `instagram_start_export`
- `instagram_get_messages`
- `instagram_send_message`
- `social_export_status`
- `social_list_export_files`
- `social_read_export`

The export tool returns immediately with a job ID. Agents should poll status and read the generated files in bounded pages.

### Direct messages

`instagram_get_messages` finds an existing conversation by exact username, retrieves the requested recent history with bounded cursor pagination, and writes the full result under:

```text
dm-exports/
└── instagram/
    └── username/
        └── 2026-07-28T.../
            ├── manifest.json
            ├── thread.json
            ├── messages.ndjson
            └── media/
```

The MCP response contains only a bounded preview; `messages.ndjson` contains the complete requested snapshot (up to the configured maximum of 1,000 messages). `/dm-exports/` is excluded from Git. Opening or fetching a conversation may create Instagram’s normal read-state behavior.

`instagram_send_message` is an immediate external-write tool. It accepts:

- `text` (up to 1,000 characters);
- `attachments`, a batch of up to 10 local JPEG/PNG, MP4/MOV, or audio files;
- `gifQuery` and optional `gifIndex`, which select and immediately send a result from Instagram’s GIF/sticker picker.

All inputs and local files are validated before the browser opens. When text, attachments, and a GIF/sticker are supplied together, Instagram receives them as separate message parts. The current web composer does not accept a local `.gif` upload; use `gifQuery` for GIF/sticker sending.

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
- normalized author, collaborator, location and reported metric fields where exposed
- extraction source and fingerprint
- explicit partial-completeness notes

## Important limitations

Instagram changes its pages frequently. This exporter captures the profile timeline response generated by the authenticated web page, normalizes embedded page data, and retains metadata/DOM fallbacks. DM history uses the session-authenticated web inbox/thread endpoints, while sending uses visible composer controls. The project does not persist session tokens, but endpoint, response-shape, or composer changes can still require an adapter update.

“Complete” means all records discoverable in the current session up to configured limits. It does not include deleted content, expired stories, inaccessible private content, content hidden by the platform, or comments that Instagram did not load.

Stories and comments are explicitly labeled best-effort. Eligible professional accounts should prefer an official Instagram API integration when its permissions and data coverage satisfy the export.

DM completeness is bounded by the requested message limit, inbox scan limit, the authenticated account’s visibility, disappearing-message state, and what Instagram’s current web endpoints return. A `submitted` send result means the composer accepted the interaction; it is not a delivery or read receipt.

## Test and syntax check

```bash
npm test
npm run check
```

## Safe-use policy

Use the software only for content you own, administer, have permission to collect, or may lawfully access and process. See [SECURITY.md](SECURITY.md).
