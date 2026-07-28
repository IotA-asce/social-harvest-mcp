# Social Harvest MCP

A local, agent-native Instagram exporter and inbox platform for Claude Code, Codex, OpenCode and other MCP clients.

The project opens a persistent Chromium profile that **you log into manually**. It exports session-accessible profile content and referenced media. Its browser-only inbox integration synchronizes visible Primary, General, Requests, and system folders into a searchable local SQLite database, downloads attachments, supports groups and immediate messaging actions, and can run an optional adaptive monitor. It does not collect passwords, solve CAPTCHAs, bypass private accounts or attempt anti-bot evasion.

## Capabilities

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
- Primary, General, Requests, and system-visible inbox synchronization, including groups
- SQLite WAL storage with normalized participants, messages, attachments, reactions, receipts, sync cursors, and FTS5 search
- Content-addressed local inbox media with SHA-256 deduplication
- Reply, react/unreact, mark read/unread, and accept/decline request actions
- Durable, acknowledged inbox event queue with silent first seeding
- Optional manual inbox monitor with jitter, bounded backoff, and authentication pause
- Mutation replay protection through optional `clientRequestId` values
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

## Local inbox

Synchronize every supported inbox folder:

```bash
npm run sync-inbox -- --folders primary,general,requests,system
npm run inbox-status
```

The same workflow is available through `instagram_start_inbox_sync` and `social_job_status`. The first successful synchronization of each account/folder is a silent seed: existing history is stored but does not generate a flood of “new message” events. Later synchronization runs add deduplicated events.

Inbox data is retained until an explicit confirmed purge and is stored as:

```text
inbox-data/
├── instagram.sqlite
├── instagram.sqlite-wal
├── instagram.sqlite-shm
└── media/
    └── ab/
        └── abcdef...<original-extension>
```

`inbox-data/` is excluded from Git. Directories are forced to owner-only mode (`0700`) and the database/media files to owner read/write mode (`0600`) on platforms that support POSIX permissions. The database and media are otherwise **plaintext**; filesystem permissions and device security are the only protection in this release.

Folder names are normalized to `primary`, `general`, `requests`, and `system`; Instagram’s `main` label maps to `primary`. The `system` folder combines Instagram’s current spam/hidden numeric buckets. Threads from an unrecognized internal response are stored as `other`, but public MCP folder filters accept only the four supported values.

## MCP server

Start it directly:

```bash
npm run mcp
```

Available tools:

- `social_capabilities`
- `instagram_start_export`
- `instagram_start_inbox_sync`
- `social_job_status`
- `social_export_status` (compatibility alias)
- `instagram_get_messages`
- `instagram_send_message`
- `instagram_list_conversations`
- `instagram_get_conversation`
- `instagram_search_messages`
- `instagram_set_message_reaction`
- `instagram_set_conversation_state`
- `instagram_handle_message_request`
- `instagram_start_inbox_monitor`
- `instagram_inbox_monitor_status`
- `instagram_stop_inbox_monitor`
- `instagram_list_inbox_events`
- `instagram_ack_inbox_events`
- `instagram_purge_inbox_data`
- `social_list_export_files`
- `social_read_export`

Export and inbox-sync tools return immediately with a job ID. Agents should poll `social_job_status`; `social_export_status` remains available so existing clients do not break.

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

`instagram_send_message` is an immediate external-write tool. It targets exactly one `username` or stable `threadId`; thread targeting supports groups. It accepts:

- `text` (up to 1,000 characters);
- `attachments`, a batch of up to 10 local JPEG/PNG, MP4/MOV, or audio files;
- `gifQuery` and optional `gifIndex`, which select and immediately send a result from Instagram’s GIF/sticker picker.
- optional `replyToMessageId`, which maps one rendered message and fails closed when the mapping is absent or ambiguous;
- optional `clientRequestId`, which returns the stored successful result on retry instead of clicking again.

All inputs and local files are validated before the browser opens. When text, attachments, and a GIF/sticker are supplied together, Instagram receives them as separate message parts. The current web composer does not accept a local `.gif` upload; use `gifQuery` for GIF/sticker sending.

Reaction, conversation-state, request-handling, and send mutations happen immediately. They return `submitted`, which means Instagram accepted the authenticated browser request or composer interaction; it does not mean delivered or read. Use a unique `clientRequestId` for safely retryable automation. IDs are retained in the local mutation audit table alongside the stored result or failure.

### Inbox events and monitoring

Subsequent syncs can persist new-message, reaction-change, explicit-unsend, message-request, and folder-change events. `instagram_list_inbox_events` reads the durable queue; `instagram_ack_inbox_events` only changes local acknowledgement state and never changes Instagram. Events stay stored until acknowledged or explicitly purged.

`instagram_start_inbox_monitor` manually starts an immediate sync followed by 60-second polling with ±15% jitter. Transient failures back off exponentially to 15 minutes. An authentication, checkpoint, or challenge failure pauses the monitor and releases its browser hold. The monitor never auto-resumes after a pause or process restart; start it again explicitly after resolving authentication. Stop it with `instagram_stop_inbox_monitor`.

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

Instagram changes its pages frequently. This project captures authenticated web responses and uses session-authenticated inbox/thread endpoints plus visible composer controls. It deliberately does not use Meta OAuth, the official Instagram APIs, or webhooks. Endpoint names, folder behavior, response shapes, reaction routes, request routes, and rendered controls can change without notice and may require an adapter update.

“Complete” means all records discoverable in the current session up to configured limits. It does not include deleted content, expired stories, inaccessible private content, content hidden by the platform, or comments that Instagram did not load.

Stories and comments are explicitly labeled best-effort. Eligible professional accounts should prefer an official Instagram API integration when its permissions and data coverage satisfy the export.

DM completeness is bounded by configured inbox/thread pages, the authenticated account’s visibility, disappearing-message state, and what Instagram’s current web endpoints return. Absence is never interpreted as deletion; only explicit tombstones/unsend state are stored as deletion. Media failures are reported separately and do not roll back successfully synchronized message metadata.

## Test and syntax check

```bash
npm test
npm run check
```

## Safe-use policy

Use the software only for content you own, administer, have permission to collect, or may lawfully access and process. See [SECURITY.md](SECURITY.md).
