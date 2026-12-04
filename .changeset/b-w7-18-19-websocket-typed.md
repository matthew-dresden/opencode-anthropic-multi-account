---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: gateway websocket errors and failed sends surface typed, never silently degrade (B-W7-18/B-W7-19 closed)

A socket error was repackaged as a clean close with no code, reason, or log; it now surfaces as a typed error message carrying the cause, and the Claude bridge answers it with a typed failure frame plus a 1011 close. A send over a non-OPEN socket silently discarded the data, leaving clients hanging on chunks that never arrived; sends over a dead socket now fail typed. The codex relay tears down its upstream on a client transport error instead of treating it as data.
