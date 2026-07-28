# Professional README Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Rework the project README into a polished, trustworthy product and operator guide without losing technical accuracy or safety disclosures.

**Architecture:** Present the project in progressive layers: concise positioning, capability overview, five-minute setup, common workflows, MCP reference, architecture/storage, operational semantics, limitations, and development guidance. Keep commands and tool names aligned with the existing package and server implementation, and retain every privacy and external-write warning in scannable callouts.

**Tech Stack:** GitHub-flavored Markdown, Mermaid, Node.js/npm commands, Model Context Protocol terminology.

---

### Task 1: Rewrite the README information architecture

**Files:**
- Modify: `README.md`

**Steps:**
1. Replace the long opening inventory with a clear product statement, compact badges, and a feature matrix.
2. Add a table of contents and a five-minute quick-start path.
3. Organize profile export, inbox sync, sending, events, monitoring, and MCP client setup into distinct operator workflows.
4. Replace the flat tool list with grouped tables that distinguish local reads, local writes, Instagram reads, and immediate Instagram mutations.
5. Add a compact Mermaid architecture diagram and concise storage layouts.
6. Consolidate privacy, retention, idempotency, browser-only limitations, and side-effect warnings without weakening them.

### Task 2: Verify documentation accuracy

**Files:**
- Verify: `README.md`
- Reference: `package.json`
- Reference: `src/mcp-server.js`
- Reference: `src/cli.js`

**Steps:**
1. Compare every documented npm command with `package.json`.
2. Compare every documented MCP tool with the registered tools in `src/mcp-server.js`.
3. Run a Markdown link/structure sanity check and `git diff --check`.
4. Run `npm test` and `npm run check` to confirm the documentation-only change ships from a healthy tree.

### Task 3: Deliver the rewrite

**Files:**
- Commit: `README.md`
- Commit: `docs/plans/2026-07-28-professional-readme.md`

**Steps:**
1. Review the rendered hierarchy for clarity and repetition.
2. Commit with `docs: professionalize project README`.
3. Merge `docs/professional-readme` into `main`.
4. Push the feature branch and updated `main` to `origin`.
