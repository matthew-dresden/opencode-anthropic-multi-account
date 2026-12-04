---
"@kyoli-gam/cli": patch
---

Fix: the CLI refuses to report success over failures (B-W7-09/B-W7-10 closed)

The opencode import swallowed a malformed or unreadable account source into zero accounts and printed "0 created" with exit 0; the source is now read typed - an absent file stays a legitimate zero, a present-but-malformed or unreadable source fails the import naming the path and the cause. The restore's backup-scan feeder swallowed an unreadable directory into "No backup found" with exit 0; the scan is now typed - a genuinely absent directory stays restored:false (and the CLI now exits 1 over it, with the printers saying FAILED), an unreadable directory fails typed, and an explicit --backup that does not exist fails typed with the remediation.
