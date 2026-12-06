---
"@kyoli-gam/gateway": patch
---

Fix: unreadable dashboard assets and unreadable usage windows fail loud instead of masquerading as not-found / healthy (B-W7-139).

`readDashboardAsset` swallowed every read error and fell through to the 404, so an asset that exists but cannot be read was indistinguishable from an absent one. The criterion is now who chose the condition: errnos that are properties of the client-chosen path shape (ENOENT, ENOTDIR, ENAMETOOLONG, ELOOP, EISDIR, EINVAL) still mean "no such asset" (404, no log), while only server-side faults (EACCES, EPERM, EIO, EMFILE and the like) raise a typed `DashboardAssetReadError` (component, failing file, errno, remediation), logged on the error channel as a `[kyoli-gam/gateway]` line with the local path JSON-escaped, plus DEL, the C1 range, the Unicode line/paragraph separators and the bidi override/isolate characters (the path is attacker-chosen, so no raw control or direction-override byte can reach the log) and answered as a 500 `dashboard_asset_read_failed` that names only the request path and errno code.

`summarizeUsageWindow` defaulted a window with no readable utilization to `used_percent: 0`, `allowed: true`, a fabricated healthy limit for unknown usage; the limit is now omitted from `/api/codex/usage` (unknown is absent, as for a missing window) and one error-channel line names the window key and the unreadable-window count. When `five_hour` is omitted the top-level `rate_limit` still falls through to the `seven_day` window, the pre-existing behavior for a missing window. A window with at least one readable account stays silent and reports the real aggregate percent.
