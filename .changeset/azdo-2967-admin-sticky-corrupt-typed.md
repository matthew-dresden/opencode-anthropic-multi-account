---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
---

The sticky-session admin API handles StickySessionCorruptError typed and stops echoing the corrupt row's key (Azure DevOps #2967).

`POST /admin/sticky-sessions/purge` previously let `StickySessionCorruptError` fall through to the generic 500, whose body carried the raw error message - and the raw sticky key, whose rows persisted under the earlier fallback format embed the last 12 characters of the bearer Authorization header. The purge route now answers with a typed `sticky_session_corrupt` error carrying `corruptCount`, `purged`, and `firstKeyFingerprint` (the sha256 of the full, untruncated key, first 16 hex characters); the raw message, key, and corrupt timestamp never reach the response. Match the fingerprint by hashing the keys listed by `GET /admin/sticky-sessions` the same way, then delete or repair the row. `StickySessionCorruptError` gains the `firstKeyFingerprint` field so hashes are always computed over the full key at the source, never over a truncated one.

`GET /admin/sticky-sessions` marks rows whose `updated_at` is not a canonical ISO-8601 timestamp with `corruptUpdatedAt: true` (counted at the top level as `corruptUpdatedAtCount`) instead of silently mapping the invalid value to age 0 / `expiresAt` null - a corrupt row no longer looks like a fresh one. The marker uses the same predicate as the purge (`isCanonicalIsoTimestamp`, now exported from `@kyoli-gam/core`): parseable and `Date.toISOString()` round-trip equal, so a row the purge refuses to age is exactly a row the list marks, and a repair must write the canonical millisecond form.
