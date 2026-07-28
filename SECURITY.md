# Security and acceptable-use boundaries

Social Harvest is designed for content that the operator owns, administers, has explicit permission to collect, or may lawfully access and process.

The MVP intentionally does not implement:

- password capture or credential automation;
- CAPTCHA solving;
- proxy rotation or fingerprint evasion;
- access-control bypasses;
- private-account discovery or authorization bypasses;
- extraction of deleted or expired content;
- attempts to defeat platform rate limits or blocks.

The persistent Playwright profile can contain authenticated browser state. Keep `.playwright-profile/` private, never commit it, and delete it when no longer required.

Direct-message snapshots contain private conversation text, participant metadata, and downloaded attachments. They are written under `dm-exports/`, which is excluded from Git. The searchable inbox database and content-addressed media are written under `inbox-data/`, which is also excluded from Git.

The inbox database and media files are plaintext. Social Harvest forces `inbox-data/` directories to mode `0700` and the SQLite/media files it creates to mode `0600` on POSIX filesystems, but it does not encrypt them. Keep the device, backups, and workspace private. Anyone with sufficient local access can read conversation history and attachments.

Inbox history, durable events, and mutation audit rows are retained until explicit purge. Use `instagram_purge_inbox_data` with an exact `threadId` or `before` timestamp and `confirm=true`; unreferenced media beneath `inbox-data/media/` is then garbage-collected. The purge is permanent. `instagram_ack_inbox_events` only acknowledges local events and is not a purge.

Treat both data directories as sensitive and remove them when no longer needed. Opening or fetching a conversation may create Instagram’s normal read-state behavior.

`instagram_send_message`, `instagram_set_message_reaction`, `instagram_set_conversation_state`, and `instagram_handle_message_request` perform immediate external writes. Text, the attachment batch, and a GIF/sticker are separate message parts, so a later failure can occur after an earlier part was already submitted. The tool reports this as `direct_send_partial`; callers should inspect `submitted_parts` before retrying.

Pass a unique `clientRequestId` to mutation tools when retry safety matters. A completed ID returns its stored result without a second browser interaction. Calls without an ID are not idempotent and can repeat an action or send duplicate messages. Mutation audit rows also contain sensitive operation/result metadata and follow inbox retention.

The optional monitor makes repeated authenticated inbox requests. It starts only through an explicit tool call, applies jitter and exponential backoff, pauses on authentication/challenge failures, and never automatically resumes after a process restart or pause. Resolve the account state manually before starting it again.

Active-story collection is disabled by default. Enabling it opens the requested stories and creates Instagram's normal story-view receipt, so the story owner may see the authenticated account in their viewer list.

The web adapter keeps captured request tokens only in memory for bounded pagination. Never add browser profiles, cookies, SQLite databases, inbox media, request bodies, exports containing sensitive material, or debugging captures of authenticated responses to Git.
