Use the social-harvest MCP tools to export an Instagram profile.

1. Call `social_capabilities`.
2. Ask for a username only if none was supplied.
3. Call `instagram_start_export` with bounded defaults.
4. Poll `social_export_status` until completed or failed.
5. List generated files with `social_list_export_files`.
6. Read only the manifest and small bounded record pages; never load the full NDJSON dataset into context.
