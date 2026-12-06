---
"@kyoli-gam/core": patch
---

A corrupt sticky-session `updated_at` fails loud at purge instead of pinning the session forever (B-W7-139 sub-item 3). The SQLite purge compared `updated_at` as TEXT, so a value like `garbage` sorted above every ISO-8601 timestamp and the row was never purged. The purge now finds rows whose `updated_at` is not a canonical ISO-8601 timestamp, deletes the valid expired rows (in one transaction with the scan), leaves the corrupt rows in place, then throws `StickySessionCorruptError` naming the sticky key, the bounded corrupt value, the count of valid rows purged, and the remediation (delete or repair the named row).
