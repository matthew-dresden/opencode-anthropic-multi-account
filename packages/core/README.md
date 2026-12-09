# @kyoli-gam/core

Shared Server Mode primitives for kyoli.

This package owns the SQLite-backed account store, sticky-session store, request-log
store, account selection pool, and account status helpers used by the gateway and CLI.

## What lives here

| Area | Purpose |
|---|---|
| Account store | Persist OAuth credentials and provider metadata locally; the SQLite store refuses a malformed `accessToken` or `refreshToken` on read and both stores refuse one on create and update (`KeyMaterialError`); an account's tokens are registered with the key-material scrubber when it is created or updated (and, for the SQLite store, when it is read; the Memory store does not register on read), and released when it is replaced or deleted (a `MemoryAccountStore` has no dispose, so a discarded instance keeps its holdings until the process exits) |
| Sticky sessions | Keep prompt-cache-heavy traffic pinned to an account |
| Request logs | Record provider, route, status, and selected account trace data; the string fields of a row are scrubbed of known credentials before it is stored (while a credential is pending because it did not fit the scrubber's registry, `model`, `accountId`, `sessionKey` and `message` are stored as `[REDACTED]`; that can persist after some capacity is freed) |
| Account pool | Select ready accounts and skip disabled, rate-limited, and auth-cooldown ones |
| Status helpers | Summarize ready, rate-limited, auth-cooldown, disabled, failed, and reauth-required accounts |

## Used by

- [`@kyoli-gam/cli`](../cli)
- [`@kyoli-gam/gateway`](../gateway)
- provider adapters through the gateway execution path

## Related

- [Root README](../../README.md)
- [`@kyoli-gam/cli`](../cli)
- [`@kyoli-gam/gateway`](../gateway)
