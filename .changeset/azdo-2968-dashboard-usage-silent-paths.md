---
"@kyoli-gam/gateway": patch
---

The gateway fails fast on a mis-set dashboard assets root and stops the residual silent usage paths (Azure DevOps #2968).

`createGateway` validates `dashboardAssetsDir` once at startup: a path that does not exist or is a regular file throws an actionable error naming the path, instead of answering a silent 404 on every dashboard request.

The unreadable-usage-window error line is logged once per window key per gateway (one gateway per process in every deployment), not on every `/api/codex/usage` request.

A usage window that mixes readable and unreadable accounts now surfaces `unreadable_windows` on the reported limit (top level and the matching `additional_rate_limits` entry): the readable max can understate real usage when some accounts' windows are unreadable, so the silent remainder is counted. A fully readable window carries no extra field and logs nothing.

The top-level `rate_limit` no longer falls back to `seven_day` when `five_hour` is present but unreadable: the response omits `rate_limit` there instead of silently describing the seven-day window without a label. The fallback to a readable `seven_day` remains only when no `five_hour` window exists at all. Unreadable windows stay omitted from `additional_rate_limits` exactly as before.
