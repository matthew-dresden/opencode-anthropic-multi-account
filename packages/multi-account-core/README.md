# opencode-multi-account-core

Shared core for kyoli OpenCode Plugin Mode.

This package is not a user-facing plugin. It is used by:

- [`opencode-codex-multi-account`](../codex-multi-account)
- [`opencode-anthropic-multi-account`](../anthropic-multi-account)

The npm package name remains `opencode-multi-account-core` for compatibility.

## What lives here

| Module | Purpose |
|---|---|
| `AccountStore` | File-locked account JSON storage |
| `AccountManager` | Account cache, selection, state mutation |
| `Executor` | Retry loop and account rotation |
| `TurnSupervisor` | Pre-output commit gate shared by Plugin and Server Mode |
| `Claims` | Cross-process account claims |
| `ProactiveRefreshQueue` | Background token refresh |
| `NativePluginLifecycle` | OpenCode loader/runtime/refresh wiring |
| `NativePluginAuth` | Shared OAuth method builder |
| `NativePluginLoader` | Shared `getAuth -> lifecycle.load -> hooks` flow |
| `NativePluginBootstrapAuth` | Stored-account to OpenCode `auth.json` sync helper |
| `redact` | The single key-material choke point: scrubber, secret registry, mask, typed refusal (see Key material) |

Provider endpoints stay in the provider packages. The Codex Responses startup classifier
lives here so Plugin and Server Mode make the same pre-output retry decision.

## Safety

- Disk writes go through file locks.
- Writes are atomic temp-file-and-rename operations.
- Concurrent refreshes for the same account are deduplicated.
- Claim-file writes are serialized.
- Accounts are only auto-disabled when another usable account remains.
- Dead process claims are released automatically.
- A corrupt or unreadable accounts file fails closed with a typed
  `CorruptStorageError` (path, reason: parse/schema/unreadable/key-material,
  remediation) — never silently empty storage. No load or save path
  overwrites a corrupt file; `readStorageFromDisk`'s optional
  `backupOnCorrupt` flag preserves the corrupt bytes in a sidecar
  `.corrupt.<timestamp>.bak` (written at the store's owner-only mode,
  retained to a bounded set) before the typed failure; the `key-material`
  class is exempt (the refused file stays in place and no backup copy is
  written, because a copy would only duplicate the malformed credential). Only the
  explicit `clear()`/delete-all path rewrites the store, and it
  read-first guards so a corrupt file refuses even there.

## Key material

`src/redact.ts` is the one place credentials (OAuth access and refresh tokens, and the
`Authorization` value built from them) are scrubbed, masked and refused. Who imports it:

- `@kyoli-gam/core` (its account stores), `opencode-codex-multi-account`,
  `opencode-anthropic-multi-account` and the `claude-code` provider import it directly from
  `opencode-multi-account-core` (the anthropic plugin bundles the `claude-code` provider's
  source, so the provider uses the same package).
- The gateway, the CLI and the `codex-chatgpt` provider depend on `@kyoli-gam/core` and not on
  this package. `@kyoli-gam/core` re-exports exactly seven names from here:
  `bearerAuthorization`, `errorMessage`, `KeyMaterialError`, `maskKey`, `redactValue`,
  `scrub` and `scrubIfString` (`packages/core/src/index.ts`). The registry-lifecycle functions
  (`reconcileSecrets`, `releaseSecrets`, `releaseSecretsExcept`, `assertKeyShapes`,
  `assertWritableKeyShapes`) and the constants are imported from
  `opencode-multi-account-core`, as `packages/core/src/accounts.ts` does.

Why it exists: on Node 22 the host's own `Headers.set` / `fetch` error embeds the whole
offending header value in its message when the value contains an interior newline, CR or
NUL, so a malformed credential would otherwise reach thrown messages, logs and client
responses. Bun's error carries no such text, which hides the problem there.

- **Registration and lifecycle.** The registry is meant to follow the live credentials, not to
  grow. Each holder (an *owner*: an accounts-file path, or one row of an account store, named
  `memory-accounts:<n>:<id>` or `sqlite-accounts:<path>:<id>`) declares the credentials it
  currently holds with `reconcileSecrets(owner, values)`; a value it no longer lists (rotated
  out, account removed) is released, and `releaseSecrets(owner)` /
  `releaseSecretsExcept(prefix, liveOwners)` release whole owners. A registered string is
  reference counted across owners, so two holders of one value do not unregister each
  other's. Owners are reconciled at accounts-file load (`readStorageFromDisk`) and after a
  successful accounts-file write, and in the `@kyoli-gam/core` stores: on create, update and
  delete; on every read of the SQLite store (the rows read are reconciled, and a full
  `list()` also releases rows that no longer exist). A rejected credential is registered
  before it is refused (subject to the bound below). A credential is registered as these strings: the value itself, its
  JSON-escaped form, and up to 16 segments of it (split at any character outside visible
  ASCII) each with its own JSON-escaped form; a string is registered only when it is at least
  8 characters long, so a credential split on a newline is still recognised piece by piece.
- **In-flight margin.** `bearerAuthorization(token, source)` remembers the last 8 distinct
  credentials per `source` label (`IN_FLIGHT_SECRETS_PER_SOURCE`), so a token that was just
  refreshed and is not yet persisted is scrubbed. The label is the fixed string at each call
  site (for example `anthropic usage lookup`), so the 8 are shared by every account that goes
  through that call site, not kept per account. A ninth distinct credential for a label
  releases the oldest remembered one; it stays registered only if an owner also holds it.
  A refused write also remembers the values it was given under the accounts-file path as its
  label, so at most the last 8 of them are kept.
- **Memory store.** `MemoryAccountStore` has no dispose or close: a discarded instance never
  releases its holdings, which stay registered until the process exits (or the owner is
  released by other means). In shipped code only the three `kyoli doctor` smoke-test paths in
  `packages/cli/src/index.ts` create one; the gateway and the other CLI commands use
  `SQLiteAccountStore`.
- **Scrubbing.** `scrub`, `scrubIfString`, `errorMessage` and `redactValue` replace every
  registered string with `[REDACTED]`. `redactValue` walks strings, object keys, `Error`
  objects (message, stack, `cause` chain, `AggregateError` members and own properties),
  maps and sets, with cycle and depth bounds. Beyond the registry, a fallback replaces any
  `Bearer <token>` (with `Bearer [REDACTED]`), any `sk-ant-...` token (with `[REDACTED]`) and
  any JWT (with `[REDACTED_JWT]`). The JWT shape is three dot-separated parts, the first two
  starting `eyJ` and the third non-empty, and the match must not start in the middle of a run
  of `[A-Za-z0-9_-]` characters: an unsigned JWT (empty third part) and one glued to a
  preceding `[A-Za-z0-9_-]` character are NOT matched by the fallback (a registered
  credential still is). A credential that is neither registered nor in one of those shapes is
  not recognised: the guarantee is "registered credentials, Bearer values, `sk-ant-` tokens
  and JWTs of those shapes", not "any secret-looking text". A string is registered only when
  it is at least 8 characters long, so a value shorter than 8 characters is not scrubbed. The
  one exception: a short value whose JSON-escaped form reaches 8 characters (control
  characters escape to several) has that escaped form registered, not the raw value. The
  patterns are linear in the input length; `tests/redact-redos.test.ts` times 240 KB
  adversarial inputs.
- **Where it is applied.** Only at the sites listed here, plus the call sites the scanner below
  checks:
  - error text built with `errorMessage(error)`;
  - every `client.app.log(...)` entry, passed through `redactValue`;
  - both request-log stores (`request_logs`), which pass each created row through
    `redactValue`;
  - the persisted `lastFailureMessage` of an account (`scrubIfString`);
  - every `Authorization: Bearer ...` value, built by `bearerAuthorization`;
  - client-facing error text at these named places: the `codex-chatgpt` provider's rebuilt
    error body for the control routes (`filterCodexControlResponse`, status 400 and up), the
    compact route's error-status body text, the upstream error messages it parses, and its
    WebSocket error frames; the gateway's Codex-to-Claude bridge failure messages, the
    gateway's WebSocket error and close events, and the admin usage-refresh message.
  Not covered: an upstream response body that is streamed through unread (a success body, or
  an error body of a route that is not rebuilt), and the `codex-chatgpt` provider's
  chat-completions error objects (`createChatCompletionError`, used for the terminal failure
  response and the mid-stream error chunk), which copy `failure.message` without scrubbing it
  at that point.
- **Call-site scanner** (`tests/callsite-routing.test.ts`, with `tests/support/callsite-scan.ts`).
  A TypeScript scanner reads the source of every workspace package and reports a site that is
  not inside a call to a choke-point function (`scrub`, `scrubIfString`, `redactValue`,
  `errorMessage`, `maskKey`, `bearerAuthorization`), matched by the callee's identifier name
  within the same non-arrow function. The rules:
  - *Caught errors.* An identifier is a caught error when its nearest declaration is a `catch`
    binding (any name, destructured too), a parameter of a `.catch(...)` callback or the
    second argument of `.then(...)` (any name), or a parameter named `e`, `err`, `error`,
    `cause`, `reason` or ending in `Error` / `Err`. Seen through `as`, `!`, parentheses and
    `?.`. A site is reported when such a value is read as `.message`, `.stack`, `.cause` or
    `.toString`, interpolated in a template, joined with `+`, put in an array that is
    `.join`ed, passed to `String`, `JSON.stringify`, `inspect`, `util.format`, `.concat`, or
    passed as an argument to a log-like callee (any callee whose text matches
    `/log|warn|debug|info|trace|print|emit/i`) or to an output callee (below).
  - *Output values.* Output calls are `console.*`, `*.app.log`, `stderr` / `stdout` `.write`,
    `response` / `res` / `socket` / `networkSocket` / `ws` `.end` / `.write` / `.send` /
    `.close`, `sendWebSocketError`, `writeUpgradeError` and `jsonResponse`. A `.message`,
    `.stack` or `.detail` read is reported inside the arguments of an output call (`jsonResponse`
    included) or of `new Response(...)`. A zero-argument `.text()` call is reported in the same
    places and also inside `new Error(...)` / `new XError(...)` and a `throw`. A
    credential-named value (a name containing token, secret, apikey, api_key, authorization,
    bearer, password, credential or passphrase, unless it ends in a non-secret suffix such as
    `Url`, `Path`, `Count`, `Type`, `Id`, `Status` or `Name`) is reported inside the arguments
    of an output call other than `jsonResponse`, inside `new Error(...)` / `new XError(...)` and
    a `throw`; it is NOT checked inside `jsonResponse(...)` or `new Response(...)` (the runner
    credential API returns an access token on purpose).
  - *Authorization values.* A `Bearer` template, a `+` with a `Bearer` literal, a
    `['Bearer', ...].join(...)` or a `'Bearer '.concat(...)` outside a choke call is reported
    (an equality comparison is not); a value set into an `authorization`,
    `proxy-authorization` or `x-api-key` header (by `.set` / `.append`, a property of that
    name, or an assignment to it) is reported unless it is a string literal, `undefined` or a
    choke call. No code path builds an `x-api-key` value: the sources only delete it.
  - *Log entries.* Every argument of a `*.app.log(...)` call must itself be a choke call.
  - *Sink wrappers.* In functions named `debugLog` or `createRequestLog`, every use of every
    parameter must be inside a choke call, inside a call to a function the scan found to
    route all its parameters, or be the handle of a method call (`client.app.log(...)`).
  - *Known limits (each probed and missed by the scanner).* It does not see: a caught error
    nested in an object literal passed to a logger, to `Response.json` or to
    `new Response(JSON.stringify(...))`; an array spread (`log(...[error])`);
    `const { message } = error`; an alias (`const alias = error; alias.message`); a helper
    whose parameter is not error-named that is handed the error; a secret that flows through
    an arbitrarily named non-error variable into a message; a value formatted in a function
    other than the one holding the caught binding. It trusts a choke-point name: a locally
    defined `scrub` that does nothing counts as routed.
- **Refusal.** A credential must be visible ASCII (0x21-0x7E) and at most 16384
  characters. Reason classes, in precedence order: `too-long`, `control-character` (below
  0x20 or 0x7F: NUL, CR, LF, TAB, DEL), `whitespace` (a space), `non-ascii`. One malformed
  entry refuses the WHOLE set being loaded, with no partial pool, nothing dropped and no
  fallback: the accounts file; for the `@kyoli-gam/core` SQLite store, the rows the read
  returns (the whole table for `list()`, a provider's rows for `listByProvider`, one row for
  `get`). The error type depends on the path: loading the accounts file throws
  `CorruptStorageError` with reason `key-material` and the `KeyMaterialError` as its `cause`;
  writing the accounts file, reading the SQLite account table, creating or updating an account
  in either `@kyoli-gam/core` store (only the `accessToken` and `refreshToken` fields are
  checked), and `bearerAuthorization` throw `KeyMaterialError` directly. The message names the
  source, the zero-based entry index, the field and the reason class (at most 10 entries, then
  "and N more") and carries no key text. The refused accounts file is left untouched and no
  backup copy of it is written. The `MemoryAccountStore` has no load step, so it checks on
  create and update only.
- **Bounds and saturation.** The registry holds at most 4096 strings and 1048576 characters
  (1 MiB) in total. A credential that would take it past either bound is not evicted for and
  not refused: its holder still holds it and credential reads, writes and
  `bearerAuthorization` carry on, but the credential is *pending*. A pending credential is NOT
  matched by `scrub`, `scrubIfString` or `errorMessage` until capacity frees (only the Bearer,
  `sk-ant-` and JWT shapes still cover it). A live credential is never evicted to make room,
  but it can be pending. While any credential is pending the registry is in *conservative
  logging mode*: `redactValue` replaces the whole value of every string, bigint, symbol,
  object, array, map, set or `Error` stored under a field name that is not in
  `conservativeLoggingSafeFields` with `[REDACTED]`; numbers, booleans, `null` and `undefined`
  are kept, and an object or array at the root is walked entry by entry (a bare string at the
  root is redacted). Object keys are scrubbed like any string (a pending credential in a key is not matched), not blanked. In request-log rows this
  blanks `accountId`, `sessionKey`, `model` and `message` (not only free text); in an `Error`,
  `message`, `stack` and `cause` are blanked and `name` and `code` are kept; the `codex-chatgpt`
  control-route error body loses `message`, `type` and `param` the same way. One key-free
  `registry-saturated` event is emitted per saturation episode (to `subscribeRegistryEvents`
  listeners, or as a JSON line on stderr when there is none). When a release frees capacity the
  pending credentials are registered and conservative mode ends. The registry is
  process-global; a restart clears it.
- **Mask.** `maskKey` shows nothing of a credential shorter than 16 characters (`****`) and
  otherwise `****...` plus its last 4 characters, counted by Unicode code point; it never
  shows a leading character. Shipped code does not call it.

The limits are constants defined in `src/redact.ts` (`MIN_SECRET_CHARS`, `MAX_KEY_CHARS`,
`MAX_SEGMENTS_PER_SECRET`, `MAX_REGISTRY_ENTRIES`, `MAX_REGISTRY_CHARS`,
`IN_FLIGHT_SECRETS_PER_SOURCE`, `MAX_LISTED_FAILURES`, `MASK_MIN_LENGTH`,
`MASK_VISIBLE_CHARS`); this README restates their values and no test pins that copy. They are
security bounds, not tunables, so there are no environment overrides.

## Checks

```bash
pnpm --filter opencode-multi-account-core test:contract:native
pnpm --filter opencode-multi-account-core typecheck
pnpm --filter opencode-multi-account-core test
```

Root no-live plugin gate:

```bash
pnpm run test:contract:native
```

## Related

- [Root README](../../README.md)
- [`opencode-codex-multi-account`](../codex-multi-account)
- [`opencode-anthropic-multi-account`](../anthropic-multi-account)
