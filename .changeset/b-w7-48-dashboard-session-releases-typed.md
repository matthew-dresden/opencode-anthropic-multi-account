---
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: dashboard session releases surface failures typed, never as invisible rejections (B-W7-48 closed)

The dashboard's session-release actions were invoked through `void`-discarded promises with no catch in the action callbacks, so a failed sticky-session delete or purge died as an unhandled rejection while the UI implied success. A failed release or purge now surfaces its error message in the dashboard's error banner (a 401 still routes to the admin token prompt instead), matching the account-action error handling.
