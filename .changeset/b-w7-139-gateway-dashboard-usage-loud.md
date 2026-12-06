---
"@kyoli-gam/gateway": patch
---

Fix: unreadable dashboard assets and unreadable usage windows fail loud instead of masquerading as not-found / healthy (B-W7-139).

`readDashboardAsset` swallowed every read error and fell through to the 404, so an asset that exists but cannot be read (EISDIR, EACCES, EIO) was indistinguishable from an absent one. Only ENOENT/ENOTDIR (genuinely absent in a root) now move on to the next root; any other errno raises a typed `DashboardAssetReadError` (component, failing file, errno, remediation), logged on the error channel with the local path and answered as a 500 `dashboard_asset_read_failed` that names only the request path and errno code. `summarizeUsageWindow` defaulted a window with no readable utilization to `used_percent: 0`, `allowed: true`, a fabricated healthy limit for unknown usage; the limit is now omitted from `/api/codex/usage` (unknown is absent, as for a missing window) and one error-channel line names the window key and the unreadable-window count.
