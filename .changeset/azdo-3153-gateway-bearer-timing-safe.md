---
"@kyoli-gam/gateway": patch
---

The gateway's bearer-token comparisons are timing-safe (Azure DevOps #3153).

The runner credential endpoint and the admin guard compared bearer secrets with plain string equality, which can return at the first differing character and leak how many leading characters of a presented token were right through response timing; the runner endpoint hands out live Claude OAuth credentials. Both comparisons (the runner `Authorization` check and both admin paths, the `Bearer` header and the `x-kyoli-admin-token` header) now route through `timingSafeSecretsMatch`, which digests both sides with SHA-256 first - so the constant-time comparison always receives two equal-length 32-byte digests and the raw primitive's unequal-length error path is unreachable - and refuses a missing or empty value closed. Responses and status codes are unchanged.
