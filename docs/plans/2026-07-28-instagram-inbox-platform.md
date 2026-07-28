# Instagram Inbox Platform Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Build a browser-only, locally searchable Instagram inbox with all visible folders and groups, incremental synchronization, immediate core messaging actions, optional adaptive monitoring, and a durable event queue.

**Architecture:** A shared Playwright session manager owns one persistent context per profile and leases isolated pages to exports, DM actions, synchronization, and monitoring. A pinned Node 20-compatible SQLite layer stores normalized inbox entities and FTS5 indexes while binary attachments remain content-addressed files. MCP tools expose bounded reads, background jobs, immediate mutations, monitor lifecycle, durable events, and explicit purge behavior without breaking existing export or DM contracts.

**Tech Stack:** Node.js 20+ ESM, Playwright, `better-sqlite3@12.6.2`, SQLite WAL/FTS5/JSON1, MCP TypeScript SDK v1, Zod, Node test runner.

---

### Task 1: Durable inbox database

**Files:**
- Create: `src/core/inbox-database.js`
- Create: `test/inbox-database.test.js`
- Modify: `package.json`
- Modify: `.gitignore`

**Steps:**
1. Add failing tests for migrations, file permissions, transactional thread/message upserts, participants, attachments, reactions, read receipts, sync cursors, event deduplication, FTS filtering, and purge/media garbage collection.
2. Run `node --test test/inbox-database.test.js` and confirm the missing-module failure.
3. Pin `better-sqlite3@12.6.2`; create `inbox-data/` as owner-only and gitignore it.
4. Implement WAL, foreign keys, busy timeout, `user_version` migrations, prepared statements, FTS5 triggers, normalized repositories, durable events, mutation audit rows, and explicit close.
5. Run focused tests, syntax checks, and commit `feat: add durable Instagram inbox storage`.

### Task 2: Shared authenticated session lifecycle

**Files:**
- Create: `src/instagram/session-manager.js`
- Create: `test/instagram-session-manager.test.js`
- Modify: `src/instagram/session.js`

**Steps:**
1. Add failing tests for concurrent leases, isolated pages, one persistent context, headless-mode conflicts, monitor-held sessions, idle closure, and idempotent shutdown.
2. Implement one manager per profile directory, 30-second idle close, dedicated pages, monitor leases, and `session_mode_conflict` errors.
3. Preserve standalone login behavior and provide dependency injection for fixture contexts.
4. Run focused tests and commit `feat: share Instagram browser sessions`.

### Task 3: All-folder incremental synchronization

**Files:**
- Create: `src/instagram/inbox-sync.js`
- Create: `test/fixtures/instagram-inbox-folders.json`
- Create: `test/instagram-inbox-sync.test.js`
- Modify: `src/instagram/direct-adapters.js`
- Modify: `src/instagram/media.js`

**Steps:**
1. Add synthetic fixtures for primary/main, general, requests, system folders, groups, pagination, reactions, receipts, tombstones, disappearing items, and unknown types.
2. Add failing tests for normalized folder mapping, cursor resume, stable deduplication, transactional upserts, content-addressed media, silent first seed, and subsequent event creation.
3. Implement bounded folder/thread pagination and per-thread history synchronization through the authenticated browser request adapter.
4. Never infer deletion from absence; apply only explicit tombstones/deletion state.
5. Persist attachments as pending, download with bounded concurrency, update final metadata, and surface partial media failures.
6. Run focused tests and commit `feat: synchronize the Instagram inbox`.

### Task 4: Searchable conversation APIs and compatibility

**Files:**
- Create: `src/instagram/inbox-service.js`
- Create: `test/instagram-inbox-service.test.js`
- Modify: `src/instagram/direct.js`

**Steps:**
1. Add failing tests for folder/unread/group/request/date pagination, bounded conversation reads, FTS phrase and filter search, live refresh, and existing snapshot compatibility.
2. Implement conversation listing, database reads, FTS search, and bounded refresh orchestration.
3. Keep `instagram_get_messages` output and snapshot behavior while additionally upserting synchronized history.
4. Extend send targeting to exactly one of username or thread ID and permit group-thread sends.
5. Run focused tests and commit `feat: add searchable Instagram conversations`.

### Task 5: Immediate core inbox actions

**Files:**
- Create: `src/instagram/inbox-actions.js`
- Create: `test/instagram-inbox-actions.test.js`
- Modify: `src/instagram/direct.js`

**Steps:**
1. Add failing mocked-browser tests for reply, react/unreact, read/unread, accept/decline request, group send, stable target mapping, ambiguity failures, partial failures, and idempotency keys.
2. Validate every action before navigation; use stable IDs or a unique rendered fingerprint and fail closed on ambiguity.
3. Add `clientRequestId` mutation auditing so retries return the stored result without another browser click.
4. Return submitted rather than delivery semantics and persist pending/submitted/failed/partial outcomes.
5. Run focused tests and commit `feat: add Instagram inbox actions`.

### Task 6: Adaptive monitor and durable events

**Files:**
- Create: `src/instagram/inbox-monitor.js`
- Create: `test/instagram-inbox-monitor.test.js`

**Steps:**
1. Add fake-clock tests for manual start/stop/status, silent initial seed, 60-second ±15% jitter, exponential backoff capped at 15 minutes, authentication pause, no overlapping polls, and durable events across service restart.
2. Implement a manually started monitor that holds a shared session lease and never auto-resumes after process restart.
3. Store new-message, reaction, explicit-unsend, seen-state, request, and folder-change events with unique dedupe keys.
4. Implement bounded list and acknowledgement behavior; acknowledgement changes only local queue state.
5. Run focused tests and commit `feat: monitor Instagram inbox changes`.

### Task 7: MCP surface, job compatibility, and shutdown

**Files:**
- Modify: `src/mcp-server.js`
- Modify: `test/mcp-server.test.js`
- Modify: `src/cli.js`

**Steps:**
1. Add failing contract tests for the new tool list, schemas, annotations, structured errors, bounded results, and old-tool compatibility.
2. Register inbox sync/job, conversation list/get/search, reaction, state, request handling, monitor lifecycle, event list/ack, and purge tools.
3. Add `social_job_status` and retain `social_export_status` as an alias.
4. Wire transport `onclose`, `SIGINT`, and `SIGTERM` to stop monitors and close browser/database services exactly once.
5. Add diagnostic CLI commands for inbox sync/status without changing the MCP-first workflow.
6. Run MCP/CLI tests and commit `feat: expose the Instagram inbox platform`.

### Task 8: Documentation, versioning, and release validation

**Files:**
- Modify: `README.md`
- Modify: `SECURITY.md`
- Modify: `package.json`
- Modify: `src/mcp-server.js`

**Steps:**
1. Document plaintext private storage, owner-only permissions, retention/purge, all tool side effects, monitor behavior, folder normalization, browser-only limitations, and no automatic restart.
2. Bump package/server version to `0.2.0` and extend `npm run check` to all new modules.
3. Run `npm test`, `npm run check`, `npm run doctor`, database permission/integrity checks, MCP in-memory smoke tests, and a redacted read-only live inbox sync.
4. Confirm no browser profile, inbox database, media, or authenticated fixture enters Git.
5. Commit `docs: document the Instagram inbox platform`, merge the feature branch into `main`, and push the feature branch and `main`.

### Fixed decisions

- Browser automation only; no Meta OAuth, official APIs, or webhooks.
- All visible folders, message requests, one-to-one conversations, and groups are in scope.
- SQLite/media are plaintext, gitignored, and protected with owner-only filesystem modes.
- History is retained until explicit purge; first sync seeds without events.
- Monitor default is 60 seconds with jitter/backoff, manually started, and not auto-resumed.
- Mutations are immediate; no draft-confirm workflow.
- Existing seven MCP tool contracts remain compatible.

