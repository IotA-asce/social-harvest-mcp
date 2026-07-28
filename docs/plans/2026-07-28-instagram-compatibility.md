# Instagram Compatibility Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make the authenticated-browser Instagram adapter reliably export the promised profile, post, reel, carousel, media, metric, comment, and opt-in active-story data through both the CLI and MCP server.

**Architecture:** Capture Instagram's current profile timeline response from the real page instead of depending on the rendered grid, then replay the captured request with Relay cursors through Playwright's shared authenticated request context. Normalize network and embedded page media objects through pure fixture-tested adapters, retain metadata/DOM fallbacks, and explicitly report partial or incompatible states instead of false completeness.

**Tech Stack:** Node.js ESM, Playwright 1.x persistent contexts, MCP TypeScript SDK 1.x, Zod 3, Node's built-in test runner, JSON/NDJSON.

---

### Task 1: Add sanitized adapter fixtures and failing normalization tests

**Files:**
- Create: `test/fixtures/instagram-profile-timeline.json`
- Create: `test/fixtures/instagram-post-page.json`
- Create: `test/instagram-adapters.test.js`
- Create: `src/instagram/adapters.js`

**Step 1: Write failing tests**

Cover image posts, reels, carousels, caption hashtags/mentions, timestamps, authors, locations, signed media candidates, metrics, duplicate nodes, malformed payloads, and profile metadata parsing. Fixtures must be synthetic and contain no session tokens, cookies, request headers, or private viewer data.

**Step 2: Run tests to verify failure**

Run: `node --test test/instagram-adapters.test.js`

Expected: FAIL because the adapter module does not exist.

**Step 3: Implement pure adapters**

Expose these functions:

```js
export function collectMediaNodes(value) {}
export function classifyMediaNode(node) {}
export function mediaNodeToItem(node) {}
export function mediaNodeToRecord(node, { source }) {}
export function parseProfileMetadata({ username, title, description, imageUrl, links, user }) {}
```

Select the largest valid image/video candidate, recurse through carousel children, convert Unix timestamps to ISO strings, deduplicate nodes by shortcode/PK, and preserve explicit `null` for unavailable values.

**Step 4: Run tests to verify pass**

Run: `node --test test/instagram-adapters.test.js`

Expected: PASS.

**Step 5: Commit**

```bash
git add src/instagram/adapters.js test/fixtures test/instagram-adapters.test.js
git commit -m "feat: add Instagram payload adapters"
```

### Task 2: Replace brittle grid discovery with captured Relay pagination

**Files:**
- Modify: `src/instagram/discover.js`
- Modify: `src/instagram/scrape.js`
- Create: `test/instagram-discover.test.js`

**Step 1: Write failing tests**

Use page/request doubles to prove that discovery captures `PolarisProfilePostsQuery`, reads `xdt_api__v1__feed__user_timeline_graphql_connection`, replays the captured form with top-level `after`/`first`, deduplicates pages, respects `maxItems`, delays between pages, and falls back to DOM links.

**Step 2: Run tests to verify failure**

Run: `node --test test/instagram-discover.test.js`

Expected: FAIL against the DOM-only implementation.

**Step 3: Implement discovery**

Return `{ items, capped, exhausted, source, profileUser, notes }`. Forward only the captured request's required Instagram headers, keep all tokens in memory, use the browser context's shared cookie jar, stop on repeated cursors/empty pages, and never write captured request data to exports or logs.

If the profile reports existing media but zero records are discoverable, fail with an adapter-compatibility error rather than marking posts/reels complete.

**Step 4: Run tests to verify pass**

Run: `node --test test/instagram-discover.test.js`

Expected: PASS.

**Step 5: Commit**

```bash
git add src/instagram/discover.js src/instagram/scrape.js test/instagram-discover.test.js
git commit -m "feat: add authenticated Instagram timeline discovery"
```

### Task 3: Normalize profiles and media from current Instagram payloads

**Files:**
- Modify: `src/instagram/extract.js`
- Modify: `src/instagram/scrape.js`
- Modify: `schemas/social-record.schema.json`
- Modify: `test/instagram-adapters.test.js`

**Step 1: Write failing tests**

Assert normalized profile counts/name/bio/links/verification/privacy and post/reel/carousel records with author, dimensions, thumbnails, durations, accessibility text, location, collaborators, and captured metrics.

**Step 2: Run tests to verify failure**

Run: `node --test test/instagram-adapters.test.js`

Expected: FAIL for fields missing from the original metadata/JSON-LD extractor.

**Step 3: Implement extraction**

Prefer the captured timeline media node; on individual pages recursively locate the matching media object in `script[type="application/json"]`; then fall back to JSON-LD/meta/DOM. Visit individual content pages only when comments are requested or the timeline node is incomplete.

**Step 4: Run tests to verify pass**

Run: `node --test test/instagram-adapters.test.js`

Expected: PASS.

**Step 5: Commit**

```bash
git add src/instagram/extract.js src/instagram/scrape.js schemas/social-record.schema.json test/instagram-adapters.test.js
git commit -m "feat: normalize Instagram profiles and media"
```

### Task 4: Extract bounded comments and opt-in stories from current UI

**Files:**
- Modify: `src/instagram/extract.js`
- Create: `test/instagram-dom.test.js`
- Modify: `README.md`
- Modify: `SECURITY.md`

**Step 1: Write failing tests**

Test comment permalink parsing (`/p/{shortcode}/c/{id}/`), author/text/time/reply IDs, duplicate removal, limit enforcement, comment-scroll progress detection, and story URL/media normalization.

**Step 2: Run tests to verify failure**

Run: `node --test test/instagram-dom.test.js`

Expected: FAIL because the original selectors require a missing `<article>` element and stories stop at the view confirmation.

**Step 3: Implement DOM extraction**

Read comments from stable comment permalinks and their local container, scroll the nearest overflow container until the limit or stagnation threshold, and avoid indiscriminately clicking reply controls. For stories, click the explicit view confirmation only when `includeStories` is true, collect bounded unique slides, stop when navigation leaves the requested owner, and label output best-effort.

Document that story collection produces Instagram's normal story-view receipt.

**Step 4: Run tests to verify pass**

Run: `node --test test/instagram-dom.test.js`

Expected: PASS.

**Step 5: Commit**

```bash
git add src/instagram/extract.js test/instagram-dom.test.js README.md SECURITY.md
git commit -m "feat: harden Instagram comments and stories"
```

### Task 5: Harden export state and MCP contracts

**Files:**
- Modify: `src/core/export-store.js`
- Modify: `src/mcp-server.js`
- Create: `src/core/export-reader.js`
- Create: `test/export-reader.test.js`
- Create: `test/mcp-server.test.js`

**Step 1: Write failing tests**

Cover failed/completed manifests, accurate completeness labels, bounded JSON and NDJSON reads, allowed extensions, byte/record limits, structured MCP results, `isError` responses, and read-only/idempotent annotations.

**Step 2: Run tests to verify failure**

Run: `node --test test/export-reader.test.js test/mcp-server.test.js`

Expected: FAIL against unbounded JSON reads and legacy tool registration.

**Step 3: Implement hardening**

Use `registerTool`, Zod input/output schemas, `structuredContent`, annotations, and explicit errors. Bound JSON by bytes, NDJSON by record count and bytes, reject unsupported file types, ensure list/read targets are regular files/directories, and keep async export job responses compact.

**Step 4: Run tests to verify pass**

Run: `node --test test/export-reader.test.js test/mcp-server.test.js`

Expected: PASS.

**Step 5: Commit**

```bash
git add src/core/export-store.js src/core/export-reader.js src/mcp-server.js test/export-reader.test.js test/mcp-server.test.js
git commit -m "feat: harden MCP export contracts"
```

### Task 6: Verify full compatibility and deliver

**Files:**
- Modify: `README.md`
- Modify: `sample-export/*` only if the documented contract changed

**Step 1: Run all static and unit checks**

```bash
npm test
npm run check
git diff --check
```

Expected: all pass.

**Step 2: Run browser/MCP smoke checks**

Run the doctor, persistent-context launch, SDK client tool listing, and a bounded public-profile export with at most three media items and five comments each. Validate every produced JSON/NDJSON file and confirm at least one post or reel is exported.

**Step 3: Review secrets and generated files**

Run `git status --ignored` and confirm `.playwright-profile/`, `exports/`, archive inputs, cookies, request tokens, and browser artifacts are untracked.

**Step 4: Commit final documentation if changed**

```bash
git add README.md sample-export
git commit -m "docs: document Instagram compatibility behavior"
```

**Step 5: Merge and push**

```bash
git switch main
git merge --ff-only feat/instagram-compatibility
git push origin main
```
