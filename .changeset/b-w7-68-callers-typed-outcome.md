---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the addAccount callers consume the typed outcome - the count-comparison probes are retired (B-W7-68 caller migration closed)

The typed outcome API (`AddAccountResult` / `AddAccountError`) landed with the manager, but its callers never switched to it: every add still derived "was it added?" from a `getAccounts().length` delta around the call, a probe that reads cache state instead of the operation's outcome, and the fallback/migration store writes still ignored the store's honest boolean.

The count-comparison probes are gone. The Codex callback wrapper and the Codex add-more loop, and the Anthropic callback wrapper, now consume the typed result directly: `added: true` keeps the "✅ Account added to multi-auth pool" print, a duplicate (`duplicate-refresh-token` / `store-duplicate`) keeps the honest "ℹ️ Account already exists" print, and a `credentials-replaced` outcome - which a count delta cannot see at all - now says so ("🔄 Credentials updated for an existing account") instead of masquerading as "already exists". A concurrent-duplicate add therefore reports from the typed outcome, never from a count that a concurrent writer can bend.

The fallback persists (`persistFallback` in both packages) and the auth.json migration (`migrateFromAuthJson`) now honor the store's inserted boolean: on a concurrent-duplicate no-op the active pointer no longer moves to the never-inserted row, the migration reports "no import" instead of success, and the caller prints "ℹ️ Account already exists in the local account store (not re-added)" instead of the "✅ Account saved." lie - the residual silent-noop surface the B-W7-68 security audit named.

Changeset covers the versioning trio per the PR-32/PR-43 precedent: the caller migrations live in the Codex and Anthropic packages, plus `migrateFromAuthJson` (re-exported by both) whose caller fix lives in the core package; the fixed group bumps all three together.
