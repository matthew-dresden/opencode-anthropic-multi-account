---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: background refresh, executor network errors, and the OAuth browser spawn surface loud (B-W7-28/B-W7-29/B-W7-30 closed)

A proactive-refresh crash was visible only with debug:true - tokens silently expired toward expiry with no visible cause; the crash and the failed auth-failure persist now land on the error channel naming the consequence. The executor's network-error path continued on the next account with only a quiet_mode-suppressed TUI toast, and the exhausted-retries message blamed "auth errors, rate limits, or token issues" even when every observed failure was a network error; network errors now always surface on the error channel and the exhausted message names the observed network causes. The Codex OAuth browser spawn discarded the exec error callback, so a missing/broken browser binary sat silently under a five-minute callback wait; the failure now logs immediately with the command, the cause, and the URL to open by hand.
