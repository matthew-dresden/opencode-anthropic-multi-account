---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
---

A non-ok upstream response with no failure signal now records a transport-classified failure in the account ledger (B-W7-81); the response still propagates to the caller unchanged.
