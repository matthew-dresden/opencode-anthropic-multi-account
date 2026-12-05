---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the dead OAuth-flow error handler is removed and token-refresh failure logs gain a non-vanishing fallback surface (B-W7-145, B-W7-146).

Two silent-failure mediums. In `addMoreAccountsLoop`, a try/catch wrapped only the plain property read `methodResult.flow` — a read that cannot throw on the non-null reference guaranteed by the `if (!methodResult) break;` guard above it — so the "Failed to start OAuth flow" handler was dead code that let a reader trust a safety net that does not exist; it is deleted (the live handler around the real throwing await, `flow.callback()`, is untouched). In `refreshToken`, both refresh-failure log calls ended `.catch(() => {})`, so the log of a token refresh failure could itself silently vanish when the app-log sink rejected; the shared `logRefreshFailure` helper now re-emits the same line to `process.stderr` — a channel that cannot be the failing sink — when the primary `client.app.log` delivery rejects.
