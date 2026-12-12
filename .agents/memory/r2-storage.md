---
name: R2 storage and production disk
description: Why files must go to Cloudflare R2 and how local-stored documents are re-sent
---
- SigV4 query params must be sorted by byte order (uppercase before lowercase), never localeCompare — otherwise multipart part uploads fail with SignatureDoesNotMatch (shown to user as HTTP 502).
- Without R2_ACCOUNT_ID (or R2_ENDPOINT) the app silently falls back to local disk (`bucket://` URIs). Production is Autoscale, so local disk is ephemeral and those binaries are lost.
**Why:** in Dec 2026, production had ~7.1k documents (2.6 GB) stored as `bucket://` because the account ID was missing.
**How to apply:** safe R2 URIs are `r2://` (server-encrypted) and `r2-enc-v1://` (browser-encrypted per 8 MB block, key derived from R2_MIGRATION_MASTER_KEY_V1 + file SHA-256). `r2-s3://` is legacy plaintext and is re-sent. With R2 active, manifest-diff treats local URIs as not uploaded and re-sends them, updating the same document record. Re-sends need a NEW migration session, because the browser's IndexedDB done-files checkpoint is per batch.
- Migration file versioning uses the source file's modification time (mtime), never access/view time. Same path + different content: same mtime updates the pointer, different or missing mtime creates Name_V2, _V3... Never overwrite without mtime.
**Why:** the user explicitly corrected this (Dec 2026).
- No PII may reach R2: object keys are HMAC-opaque and no name/folder metadata is sent. Never use SESSION_SECRET or fixed keys for encryption.
**Why:** LGPD requirement stated by the user.
- Legacy plaintext `r2-s3://` documents (production had tens of thousands in Dec 2026) are converted by the admin re-encrypt routine on the R2 migration screen, not by re-selecting folders.
**Why:** re-sending via the browser only fixes folders that are picked again.
**How to apply:** the old R2 object is deleted only after the new encrypted object is re-read and its SHA-256 matches, and only when no table references the old URI; local `bucket://` files are never deleted.
- Folder permission rules must be matched in the same canonical form the migration writes: >250-char names shortened, NFC, lowercase (both NFC/NFD variants tried). Plain lowercase prefix match let "deny" rules be bypassed.
**Why:** rules are typed with the original long/accented names; migrated docs store shortened names. Regression tests: `bun run test:folder-permissions`.
- Attachment downloads (r2://, bucket://, r2-enc-v1://) stream with Range. Full responses verify GCM tag + SHA-256 before the last piece; partial ranges of single-GCM objects (r2://, bucket://) are decrypted as AES-CTR (counter starts at 2) and are NOT authenticated.
**Why:** GCM over a whole file can only be authenticated by reading all of it; re-reading the full object for every PDF range request was not acceptable.
**How to apply:** don't "fix" range reads by reading the whole object; to authenticate ranges, convert objects to r2-enc-v1:// (per-block GCM). Regression tests: `bun run test:bucket-stream` (bucket://) and `bun run test:chunk-stream` (r2-enc-v1:// against a mock R2 server; no real R2 needed).
- The legacy re-encrypt job state lives in the DB (system_settings row) with a heartbeat lease; any instance resumes it automatically once the owner's heartbeat goes stale (~90 s). Frequent state writes must set `app.audit_skip='1'` in the same transaction, because every table has an auto-audit trigger.
**Why:** production is Autoscale (instances can die mid-run) and heartbeat writes would otherwise flood audit_logs.
**How to apply:** regression tests: `npm run test:reencrypt-lease` (uses the dev DB with a temporary key).
- The re-encrypt routine covers every table with its own file URI (documents plus WhatsApp media, call recordings, communication archives, legal-process attachments), walking them in a fixed order saved in the job state; new sources must be appended at the END of that list.
**Why:** the persisted resume position is (source index, id cursor); reordering would make a resumed job skip or redo a table.
**How to apply:** records sharing one old object are all repointed together (rows without a hash get the verified hash; rows with a different hash are left and keep the old object alive). In Dec 2026 production had no legacy rows in those extra tables. Regression tests: `npm run test:reencrypt-sources` (dev DB + mock R2).
