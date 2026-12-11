---
name: R2 storage and production disk
description: Why files must go to Cloudflare R2 and how local-stored documents are re-sent
---
- SigV4 query params must be sorted by byte order (uppercase before lowercase), never localeCompare — otherwise multipart part uploads fail with SignatureDoesNotMatch (shown to user as HTTP 502).
- Without R2_ACCOUNT_ID (or R2_ENDPOINT) the app silently falls back to local disk (`bucket://` URIs). Production is Autoscale, so local disk is ephemeral and those binaries are lost.
**Why:** in Dec 2026, production had ~7.1k documents (2.6 GB) stored as `bucket://` because the account ID was missing.
**How to apply:** R2 URIs are `r2://` / `r2-s3://`. With R2 active, manifest-diff treats local URIs as not uploaded and re-sends them, updating the same document record. Re-sends need a NEW migration session, because the browser's IndexedDB done-files checkpoint is per batch.
