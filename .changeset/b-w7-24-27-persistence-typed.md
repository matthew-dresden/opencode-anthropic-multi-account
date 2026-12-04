---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the claim and persistence background writes surface failures loud, never silently (B-W7-24/B-W7-25/B-W7-26/B-W7-27 closed)

A failed cross-process claim write was swallowed inside writeClaim itself, so the write resolved as-if-held and two processes could take the same account; it now rejects typed. The manager's fire-and-forget persistence writes - the claim write, the active-account persistence, the OpenCode auth sync, and the OpenCode auth clear - discarded every rejection with catch(() => {}), so stale or expired credentials silently persisted and memory diverged from disk on failure; every rejection now surfaces loud on the error channel naming the operation and the cause (the writes stay fire-and-forget by design - selection never blocks on persistence - but a failure is never silently ignored).
