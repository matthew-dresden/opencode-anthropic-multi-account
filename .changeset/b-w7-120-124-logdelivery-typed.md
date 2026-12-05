---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: parse failures and log-delivery failures surface typed, with stderr as the last-resort channel (B-W7-120, B-W7-124).

Two silent-failure mediums in the anthropic plugin. `extractFirstUserText` collapsed any parse failure into an empty first-user message with zero trace; the failure now surfaces as a typed warn naming only the error NAME and the input byte-length — never `error.message`, which V8 embeds with fragments of the payload (user prompts) — and the empty fallback stays the non-fatal contract (pinned). The migrated log deliveries — the token refresh path's refresh-failure log, `debugLog`, `showToast`'s delivery-failure record, and the six plugin-init logs — no longer end `.catch(() => {})`, so a log can no longer silently vanish when the app-log sink itself rejects; the shared `deliverLogWithStderrFallback` helper now re-emits the same line to `process.stderr` — a channel that cannot be the failing sink — keeping each line's level, mirroring the landed codex `logRefreshFailure` fix. Other log deliveries in the package stay under their own audit rows.
