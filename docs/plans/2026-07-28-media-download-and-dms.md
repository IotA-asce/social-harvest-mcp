# Media Download and Instagram DM Integration Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Persist every session-accessible Instagram media asset locally and add MCP tools that can capture recent direct-message history for an exact username and explicitly send text, supported local attachments, or a selected GIF/sticker.

**Architecture:** Add a reusable streaming media downloader below both profile exports and DM snapshots, keeping remote URLs while recording relative local paths, byte sizes, MIME types, and SHA-256 hashes. Read DM history through Instagram's authenticated web inbox/thread endpoints with bounded cursor pagination, normalize private payloads into stable records, and use the visible Instagram composer for mutations so uploads and GIF selection follow the logged-in web session. MCP handlers remain thin orchestration layers with explicit read/write annotations and bounded outputs.

**Tech Stack:** Node.js 20 ESM, Playwright 1.x persistent Chromium contexts, MCP TypeScript SDK 1.x, Zod 3.x, Node's test runner.

---

## Audit findings and constraints

- The authenticated web endpoint `/api/v1/direct_v2/inbox/` returns inbox pages with exact participants, thread IDs, and an `oldest_cursor`; `/api/v1/direct_v2/threads/{thread_id}/` returns bounded message pages and accepts that cursor for older pages.
- The current composer exposes one contenteditable textbox and one multi-file input accepting audio, MP4/MOV video, PNG, and JPEG. GIFs/stickers are selected through a separate search dialog and a result click sends immediately.
- Reading a conversation may update Instagram's normal read state. Sending text, uploading an attachment, or selecting a GIF/sticker is an immediate external write and must never occur during automated validation.
- The existing `itsmaddymay` export contains 337 primary media assets, 57 video thumbnails, and one profile image: 395 reachable files totaling approximately 374 MB from current response headers.

### Task 1: Specify and test local media persistence

**Files:**
- Create: `test/media-downloader.test.js`
- Create: `src/core/media-downloader.js`
- Modify: `src/core/export-store.js`

**Steps:**
1. Write failing tests for deterministic safe paths, extension selection from MIME type, streamed bytes, SHA-256 metadata, retry/failure records, deduplication, and export-directory containment.
2. Run `node --test test/media-downloader.test.js` and confirm the new tests fail.
3. Implement a bounded-concurrency downloader using native `fetch`, temporary sibling files, byte limits, response validation, and atomic renames.
4. Add export-store media counters (`discovered`, `downloaded`, `failed`, `bytes`) and a `media/` directory to file listings.
5. Re-run the focused tests and commit the isolated downloader/store change.

### Task 2: Integrate media downloading with profile export and backfill

**Files:**
- Modify: `src/instagram/scrape.js`
- Modify: `src/cli.js`
- Modify: `src/mcp-server.js`
- Modify: `package.json`
- Create: `test/instagram-media-export.test.js`

**Steps:**
1. Write failing tests that require profile images, post/reel/carousel sources, video thumbnails, and story assets to receive local metadata before their records are persisted.
2. Add normalized options for `downloadMedia` (default true), `downloadThumbnails` (default true), media concurrency, retry count, and per-file byte limit.
3. Download the profile image and each content/story asset into deterministic record subdirectories; retain source URLs and add local relative paths, status, bytes, MIME type, and SHA-256.
4. Add a `download-media` CLI command that safely rewrites an existing export's JSON/NDJSON records through temporary files, updates the manifest, and resumes already-valid local files.
5. Expose the download controls on `instagram_start_export`, update progress events, and make failed media downloads explicit in errors/manifest completeness.
6. Run the focused and full unit tests and commit the export integration.

### Task 3: Specify and normalize direct-message payloads

**Files:**
- Create: `test/fixtures/instagram-direct-thread.json`
- Create: `test/instagram-direct-adapters.test.js`
- Create: `src/instagram/direct-adapters.js`

**Steps:**
1. Create synthetic-only fixtures covering text, image, video, audio/voice, animated media, reel/post shares, reactions, replies, deleted/unknown items, and cursor metadata.
2. Write failing tests for exact participant matching, timestamp conversion, sender direction, stable message IDs, attachment extraction, reactions/replies, and unknown-type preservation.
3. Implement pure inbox/thread/message normalizers without retaining raw API payloads or authentication material.
4. Run the adapter tests and commit the normalization layer.

### Task 4: Implement bounded DM capture and private local snapshots

**Files:**
- Create: `src/instagram/direct.js`
- Create: `src/core/direct-store.js`
- Create: `test/instagram-direct.test.js`
- Modify: `.gitignore`
- Modify: `src/mcp-server.js`

**Steps:**
1. Write failing tests with mocked page `fetch` calls for inbox pagination, exact-case-insensitive username matching, thread pagination, deduplication, ordering, limits, authentication errors, and thread-not-found errors.
2. Implement authenticated same-origin fetch helpers and bounded cursor loops with no hard-coded session tokens.
3. Save each capture under `dm-exports/instagram/{username}/{timestamp}/` as `thread.json`, `messages.ndjson`, optional downloaded `media/`, `errors.ndjson`, and `manifest.json`; gitignore `/dm-exports/`.
4. Add `instagram_get_messages` with a strict username, `limit` capped at 1,000, bounded thread-page scanning, local attachment downloads, a saved snapshot path, and a small bounded preview in MCP structured content.
5. Mark the tool read-only with respect to sending while documenting that opening/fetching a thread may produce Instagram's normal read-state behavior.
6. Run focused tests and commit DM capture.

### Task 5: Implement explicit DM sending through the Instagram composer

**Files:**
- Modify: `src/instagram/direct.js`
- Create: `test/instagram-direct-send.test.js`
- Modify: `src/mcp-server.js`

**Steps:**
1. Write failing mocked-Playwright tests that reject missing content, invalid/unreadable files, unsupported types, excessive attachment counts/sizes, and ambiguous usernames before any send interaction.
2. Implement existing-thread navigation and new-thread exact username selection without clicking the final send control until all inputs validate.
3. Send non-empty text through the contenteditable composer, supported local files through the multi-file input, and a GIF/sticker query through the picker with an explicit result index.
4. Wait for observable composer/network completion and return a per-part status without echoing attachment bytes or session data.
5. Add `instagram_send_message` with unmistakable immediate-send wording and annotations `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, and `openWorldHint: true`.
6. Run send safety tests only; do not send a live validation message without an explicit recipient and content from the user. Commit the send layer.

### Task 6: Documentation, backfill, and end-to-end verification

**Files:**
- Modify: `README.md`
- Modify: `SECURITY.md`
- Modify: `src/mcp-server.js`
- Runtime ignored output: `test-exports/instagram/itsmaddymay/2026-07-28T06-45-01-500Z/`

**Steps:**
1. Document default local media persistence, directory contracts, DM capture/read-state caveat, supported composer file types, GIF/sticker behavior, and immediate-send semantics.
2. Run `download-media` against the existing ignored `itsmaddymay` test export, including profile image and thumbnails.
3. Verify every referenced successful `local_path` exists under the export directory, sizes match, SHA-256 hashes match, no temporary files remain, and manifest counts/bytes match disk state.
4. Run `npm test`, `npm run check`, `npm run doctor`, MCP tool-list/call contract tests, and a read-only live inbox/thread pagination smoke test with redacted output.
5. Confirm `git status --short` contains only intentional source/docs changes and no private profiles, DM snapshots, or test-export media.
6. Commit documentation, merge the feature branch into `main`, and push both the feature branch and updated `main` to the configured remote.

