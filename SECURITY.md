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

Direct-message snapshots contain private conversation text, participant metadata, and downloaded attachments. They are written under `dm-exports/`, which is excluded from Git. Treat that directory as sensitive, restrict filesystem access, and remove snapshots when they are no longer needed. Opening or fetching a conversation may create Instagram’s normal read-state behavior.

`instagram_send_message` performs an immediate external write. Text, the attachment batch, and a GIF/sticker are separate message parts, so a later failure can occur after an earlier part was already submitted. The tool reports this as `direct_send_partial`; callers should inspect `submitted_parts` before retrying. Repeating a send call is not idempotent and can send duplicates.

Active-story collection is disabled by default. Enabling it opens the requested stories and creates Instagram's normal story-view receipt, so the story owner may see the authenticated account in their viewer list.

The web adapter keeps captured request tokens only in memory for bounded pagination. Never add browser profiles, cookies, request bodies, exports containing sensitive material, or debugging captures of authenticated responses to Git.
