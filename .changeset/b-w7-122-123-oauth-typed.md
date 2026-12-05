---
"opencode-multi-account-core": patch
"opencode-codex-multi-account": patch
"opencode-anthropic-multi-account": patch
---

Fix: OAuth browser-launch failures surface typed with the manual authorize URL, and the dead post-exchange usage call is removed (B-W7-122, B-W7-123).

`openBrowser` swallowed launch failures in an empty exec callback and a silent catch - the login flow announced "waiting for browser authorization" while a failed `open`/`xdg-open` left the user stranded without the URL; failures now surface on the error channel naming the command, the failure detail, and the authorize URL to open manually (mirrors the cli B-W7-141 fix; the best-effort nature stays - the flow continues with manual URL entry). The post-exchange `fetchUsage` call in `loginWithOAuth` was dead code: its result was discarded from birth, the usage cache is populated exclusively by the quota-check flow, and `fetchUsage` never rejects, so the surrounding catch was unreachable - removed with its now-pointless test seam.
