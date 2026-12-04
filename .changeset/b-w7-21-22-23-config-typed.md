---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: config load/update and pool/chain config failures fail typed, never silently degrade (B-W7-21/B-W7-22/B-W7-23 closed)

An unreadable, malformed, or schema-invalid plugin config silently became the defaults - quietly turning off claims, quotas, and refresh; it now fails typed naming the path and the cause (a missing file stays a legitimate fresh-install default). A one-field config update over a corrupt or unreadable file silently rewrote the whole file with only that field, destroying the rest; the update now refuses typed and leaves the file untouched. Pool/chain config parse or validation errors silently loaded as "no pools, no chains" - cascade failover off with zero indication; they now fail typed (a missing file stays legitimately empty).
