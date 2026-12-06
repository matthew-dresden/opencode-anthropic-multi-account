---
"@kyoli-gam/core": patch
---

A corrupt sticky-session `updated_at` fails loud at purge instead of pinning the session forever (B-W7-139 sub-item 3). The SQLite purge compared `updated_at` as TEXT, so a value like `garbage` sorted above every ISO-8601 timestamp and the row was never purged. The purge now finds rows whose `updated_at` is not a canonical ISO-8601 timestamp, deletes the valid expired rows (in one transaction with the scan), leaves the corrupt rows in place, then throws `StickySessionCorruptError` naming the sticky key, the bounded corrupt value, the count of valid rows purged, and the remediation (delete or repair the named row).

Non-canonical date text (for example `2020-01-01`) is now treated as corrupt too: it was previously text-compared against the cutoff and purged or pinned by accident of sort order. The in-memory store raises the same typed error for a non-canonical `updatedAt`, the error's `key` and value are length-bounded (a truncated key is a prefix to match against `listStickySessions()`, not a verbatim argument for `deleteStickySession`), the corrupt rows are named in a deterministic order, and a failing rollback can no longer mask the original error.
