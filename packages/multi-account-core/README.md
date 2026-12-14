# opencode-multi-account-core

Shared core for kyoli OpenCode Plugin Mode.

This package is not a user-facing plugin. It is used by the two plugins:

- [`opencode-codex-multi-account`](../codex-multi-account)
- [`opencode-anthropic-multi-account`](../anthropic-multi-account)

`@kyoli-gam/core` and the `claude-code` provider also import it directly (see
[Key material](#key-material)).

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
  written, because a copy would duplicate the malformed credential). Only the
  explicit `clear()`/delete-all path rewrites the store, and it
  read-first guards so a corrupt file refuses even there.

## Key material

`src/redact.ts` is where credentials (OAuth access and refresh tokens, and the
`Authorization` value built from them) are scrubbed, masked and refused. Who imports it:

- `@kyoli-gam/core` (its account stores), `opencode-codex-multi-account`,
  `opencode-anthropic-multi-account` and the `claude-code` provider import it directly from
  `opencode-multi-account-core` (the anthropic plugin bundles the `claude-code` provider's
  source, so the provider uses the same package).
- The gateway, the CLI and the `codex-chatgpt` provider depend on `@kyoli-gam/core` and not on
  this package. `@kyoli-gam/core` re-exports seven names from here: `bearerAuthorization`,
  `errorMessage`, `KeyMaterialError`, `maskKey`, `redactValue`, `scrub` and `scrubIfString`
  (`packages/core/src/index.ts`). The registry-lifecycle functions (`reconcileSecrets`,
  `releaseSecrets`, `releaseSecretsExcept`, `assertKeyShapes`, `assertWritableKeyShapes`) are
  imported from `opencode-multi-account-core`, as `packages/core/src/accounts.ts` does; the
  constants are available from it.

Why it exists: on Node 22 the host's own `Headers.set` / `fetch` error embeds the
offending header value in its message when the value carries a NUL, CR or LF. Probed with
Node 22.23.2: `Headers.set` also rejects a character above U+00FF, but that error did not
include the value, and it accepts tab, SOH, DEL, space and U+00E9. A malformed credential
would otherwise reach thrown messages, logs and client responses. Probed with Node 22.23.2
and Bun 1.4.5: for a NUL, CR or LF the Node errors include the value, the Bun errors
(`Header 'authorization' has invalid value`) do not.

- **Registration and lifecycle.** The registry is meant to follow the live credentials and
  not to accumulate the values seen. A holder (an *owner*: an accounts-file path, or
  one row of an account store, named `memory-accounts:<n>:<id>` or
  `sqlite-accounts:<path>:<id>`) declares the credentials it currently holds with
  `reconcileSecrets(owner, values)`; a value it no longer lists (rotated out, account removed)
  is released, and `releaseSecrets(owner)` / `releaseSecretsExcept(prefix, liveOwners)`
  release the values of an owner. A registered string is reference counted across owners,
  so one holder does not unregister the other's secret when two hold one value
  (tests/redact-registry.test.ts). Owners are reconciled at
  accounts-file load (`readStorageFromDisk`) and after a successful accounts-file write, and
  in the `@kyoli-gam/core` stores: on create, update and delete, and on a read of the SQLite
  store (the rows read are reconciled, and a full `list()` also releases rows that no longer
  exist). A rejected credential is registered before it is refused (subject to the bound
  below). A credential is registered as these strings: the value itself, its JSON-escaped
  form, and the first 16 segments of 8 or more characters (split at a character outside
  visible ASCII), and the JSON-escaped forms of those strings. A string is registered when it is
  at least 8 characters long, and not otherwise, so a credential split on a newline is recognised piece by piece
  for up to 16 pieces (probe: a 20-segment credential left its 17th segment in the output).
- **In-flight margin.** `bearerAuthorization(token, source)` remembers up to 8 distinct
  credentials per `source` label (`IN_FLIGHT_SECRETS_PER_SOURCE`), so a token that was just
  refreshed and is not yet persisted is scrubbed. The label is the string at a call site
  (for example `anthropic usage lookup`), so the 8 are shared by the accounts that go through
  that call site, not kept per account. The order is first seen, not last used: using a
  remembered credential again does not refresh it (probe: A to H, A again, then I dropped A).
  A ninth distinct credential for a label drops the oldest remembered one, which stays
  registered if an owner also holds it. These entries are held under an owner named
  `in-flight:<source>`, and they can be pending like other credentials. A refused write remembers the
  values it was given the same way: under the accounts-file path as its label for the accounts
  file, and under the label `account credentials being stored` for the `@kyoli-gam/core`
  stores.
- **Memory store.** `MemoryAccountStore` has no dispose or close: a discarded instance does
  not release its holdings, which stay registered until the process exits (or the owner is
  released by other means). Shipped code creates one in three places in `packages/cli/src/index.ts`
  (`runClaudeFingerprintDoctor`, `runClaudeObedienceDoctor` and `captureKyoliClaudeOutbound`;
  `kyoli doctor claude --smoke` is a separate mode); the gateway and the other CLI commands use
  `SQLiteAccountStore`.
- **Scrubbing.** `scrub`, `scrubIfString`, `errorMessage` and `redactValue` replace the
  registered strings with `[REDACTED]`. `redactValue` walks strings, object keys, `Error`
  objects (message, stack, `cause` chain, `AggregateError` members and own properties), maps
  and sets. An object 16 or more levels below the root becomes `[max-depth]` (probe: 15 wrappers keep the leaf, 16 produce it) and a cycle becomes
  `[circular]`. The work is bounded (Azure DevOps #3154): a shared reference is
  WALKED once per `redactValue` call and every LATER reference contributes the
  `[shared]` marker, so the redacted output stays acyclic and JSON.stringify-linear
  (before the fix a shared reference reachable by several paths was walked once per
  path, and a shared-reference DAG with fan-out 8 took about 12 ms at depth 5, 90 ms
  at depth 6 and 700 ms at depth 7, roughly 7.5x per level), and `MAX_WALK_NODES`
  (1,048,576) caps the walk calls per call - about 64 ms per
  million short strings - so beyond the budget the remainder fails to the conservative
  redaction (`[REDACTED]`), never unbounded work. A wide array is still walked entry by entry
  within the budget (an array of 1,000,000 short strings took about 64 ms). The inputs are
  objects the plugins build for log entries. Beyond the registry, a fallback replaces a
  `Bearer <token>` (with
  `Bearer [REDACTED]`), an `sk-ant-...` token (with `[REDACTED]`) and a JWT (with
  `[REDACTED_JWT]`), whether or not it is registered. The JWT shape is three dot-separated
  parts, the first two starting `eyJ` and the third non-empty, and the match must not start in
  the middle of a run of `[A-Za-z0-9_-]` characters: an unsigned JWT (empty third part) and one
  glued to a preceding `[A-Za-z0-9_-]` character are NOT matched by the fallback (a registered
  credential still is). A credential that is neither registered nor in one of those shapes is
  not recognised: the guarantee is "registered credentials, Bearer values, `sk-ant-` tokens
  and JWTs of those shapes", and not other secret-looking text. A string is registered when
  it is at least 8 characters long, so a value shorter than 8 characters is not scrubbed; one
  exception: a short value whose JSON-escaped form reaches 8 characters (control characters
  escape to several) has that escaped form registered, not the raw value. The scrub patterns
  avoid a quadratic rescan (the JWT pattern took about 3.5 s on 120 KB of `eyJ` repeated
  before its left-boundary check); `tests/redact-redos.test.ts` times 240 KB adversarial
  inputs.
- **Where it is applied.** At the sites listed here (the list is not exhaustive), plus the call
  sites the scanner below checks:
  - error text built with `errorMessage(error)`;
  - the `client.app.log(...)` entries, passed through `redactValue`;
  - both request-log stores (`request_logs`), which pass a created row through
    `redactValue`;
  - the persisted `lastFailureMessage` of an account (`scrubIfString`);
  - the `Authorization: Bearer ...` values the sources build, through `bearerAuthorization`
    (a convention: the scanner enforces it for the shapes it sees);
  - client-facing error text, at these places among others (the list is not exhaustive):
    the `codex-chatgpt` provider's rebuilt error body for the control routes
    (`filterCodexControlResponse`, status 400 and up), the compact route's error-status body
    text and its transient responses (`compactTransientResponse`), the upstream error messages
    it parses, and its WebSocket error frames; the Codex response-failure body built in
    `adapters/codex-responses.ts` (`scrubIfString(failure.message)`); the gateway's
    `writeGatewayErrorResponse` 5xx body, the runner credential errors, the Codex reset
    errors, the model-catalog error, the Codex-to-Claude bridge failure messages, the
    WebSocket error and close events, and the admin usage-refresh message.

  Known not to be scrubbed (the list is not exhaustive either): an upstream response body that is streamed through unread (a success body, or
  an error body of a route that is not rebuilt), and the `codex-chatgpt` provider's
  chat-completions error objects (`createChatCompletionError`, used for the terminal failure
  response and the mid-stream error chunk), which copy `failure.message` without scrubbing it
  at that point.
- **Call-site scanner** (`tests/callsite-routing.test.ts`, with `tests/support/callsite-scan.ts`).
  A TypeScript scanner reads the `src` directory of the packages under `packages/*` and
  `packages/providers/*` (not the `apps/*` glob that `pnpm-workspace.yaml` also lists, where no
  directory exists today, and not other directories of a package) and reports a site that is
  not inside a call to a choke-point function (`scrub`, `scrubIfString`, `redactValue`,
  `errorMessage`, `maskKey`, `bearerAuthorization`) within the same non-arrow function. It walks
  the syntax tree, and it matches names in these places: the parameter names treated as caught
  errors (`ERROR_NAME`), the callee text of log-like calls (`LOG_LIKE`), credential-named values
  (`CREDENTIAL_NAME` with `NON_SECRET_SUFFIX`), the choke-point names (a choke call is matched by
  the callee's identifier text), the header names (`AUTH_HEADER`) and the sink-wrapper names
  `debugLog` and `createRequestLog`. A member call such as `redact.scrub(x)` is not recognised
  as a choke call (probed: reported unrouted). The rules:
  - *Caught errors.* An identifier is a caught error when its nearest declaration is a `catch`
    binding (the name is not matched; destructured too), a parameter of a `.catch(...)` callback
    or the second argument of `.then(...)` (the name is not matched), or a parameter named `e`, `err`, `error`,
    `cause`, `reason` or ending in `Error` / `Err`. Seen through `as`, `!`, parentheses and
    `?.`. A site is reported when such a value is read as `.message`, `.stack`, `.cause` or
    `.toString`, interpolated in a template, joined with `+`, put in an array that is
    `.join`ed, passed to `String`, `JSON.stringify`, `inspect`, `util.format`, `.concat`, or
    passed as an argument to a log-like callee (a callee whose text matches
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
    choke call. No code path builds an `x-api-key` value: the sources delete it.
  - *Log entries.* The arguments of a `*.app.log(...)` call must themselves be choke calls.
  - *Sink wrappers.* In functions named `debugLog` or `createRequestLog`, a use of a
    parameter must be inside a choke call, inside a call to a function the scan found to route
    its parameters, or be the handle of a method call (`client.app.log(...)`). The scan
    iterates the delegation for at most three passes, so a long chain of helpers can be
    reported as unrouted (a false positive; probed with the helpers declared after the wrapper:
    a chain of three helpers was routed, a chain of four was not).
  - *Known limits (probed and missed by the scanner).* It does not see: a caught error
    nested in an object literal passed to a logger, to `Response.json` or to
    `new Response(JSON.stringify(...))`; an array spread (`log(...[error])`);
    `const { message } = error`; an alias (`const alias = error`) whose `.message` is read inside
    `new Error(...)` (probed: not reported; the same read inside `console.error(...)` arguments
    is reported); a helper whose parameter is not error-named that is handed the error; a
    secret that flows through a variable with an arbitrary name into a message; a value
    formatted in a function other than the one holding the caught binding. It trusts a
    choke-point name: a locally defined `scrub` that is a no-op counts as routed (probed).
- **Refusal.** A credential must be visible ASCII (0x21-0x7E) and at most 16384
  characters. Reason classes, in precedence order: `too-long`, `control-character` (below
  0x20 or 0x7F: NUL, CR, LF, TAB, DEL), `whitespace` (a space), `non-ascii`. One malformed
  entry refuses the set being loaded, with no partial pool and no fallback (pinned for the cases in the key-leak tests of `multi-account-core` and `core`): the accounts
  file; for the `@kyoli-gam/core` SQLite store, the rows the read returns (the full table for
  `list()`, a provider's rows for `listByProvider`, one row for `get`). The error type depends
  on the path: loading the accounts file throws `CorruptStorageError` with reason
  `key-material` and the `KeyMaterialError` as its `cause`; writing the accounts file, reading
  the SQLite account table, creating or updating an account in either `@kyoli-gam/core` store
  (the `accessToken` and `refreshToken` fields are the ones checked), and `bearerAuthorization`
  throw `KeyMaterialError` directly. The refusals built by `assertKeyShapes` (the load and
  write checks) name the source, the zero-based entry index, the field and the reason class (at
  most 10 entries, then "and N more") and carry no key text; the `bearerAuthorization` error
  names the source and the reason class (read from `redact.ts`; no test pins the fields it names), with no key text. The refused accounts file is left untouched and no backup copy of it is written. The
  `MemoryAccountStore` has no load step, so it checks on create and update.
- **Bounds and saturation.** The registry holds at most 4096 strings and 1048576 characters
  (1 MiB) in total (boundary tests in `tests/redact-registry.test.ts`). A credential that would
  take it past either bound is not refused and no other credential is evicted for it: its
  holder still holds it; a load check and `bearerAuthorization` keep working at capacity
  (`tests/redact-registry.test.ts`), writes were read from the code to have no throw path for
  capacity and no test pins them; but the credential is *pending*. A pending credential is not matched on its own by `scrub`,
  `scrubIfString` or `errorMessage` until capacity frees; a form it shares with a credential
  another owner registered is matched (probe: a pending credential whose segment equals a
  registered credential's segment had that segment redacted), and the Bearer, `sk-ant-` and
  JWT shapes cover a pending credential that has one of those shapes (an opaque token is not
  covered). An owner-held credential is not evicted to make room (the
  in-flight entries above are the exception: they are trimmed past the margin), but it can be
  pending. While a credential is pending the registry is in *conservative logging mode*:
  `redactValue` replaces the value of a string, bigint, symbol, object, array, map, set or
  `Error` stored under a field name that is not in `conservativeLoggingSafeFields` with
  `[REDACTED]`; numbers, booleans, `null` and `undefined` are kept; an object, array, `Map` or
  `Set` at the root is walked entry by entry; a bare string at the root is redacted. Object
  keys are scrubbed like a string (a pending credential in a key is not matched), not
  blanked. In a `client.app.log` entry this leaves `body`, `service` and `level` and blanks
  `message` and `extra`. In request-log rows it blanks `accountId`, `sessionKey`, `model` and
  `message`; in an `Error`, `message`, `stack` and `cause` are blanked and `name` and `code`
  are kept; the `codex-chatgpt` control-route error body loses `message`, `type` and `param`
  the same way. The allowlist includes fields that can carry text: `name`, `label`,
  `reason` and a string under `body` can carry text an operator or a remote party supplied
  (for example the WebSocket close reason in `packages/gateway/src/websocket.ts`), and it is
  shown after the usual scrub. One key-free `registry-saturated` event is emitted per
  saturation episode (to `subscribeRegistryEvents` listeners, or as a JSON line on stderr
  when there is no listener). A release retries the pending credentials: those that now fit
  are registered, and conservative mode ends when no credential is pending (probe: three
  pending, one filler released, two still pending and still conservative). The registry is
  process-global; a restart clears it.
- **Mask.** `maskKey` returns `****` for a credential shorter than 16 characters and
  otherwise `****...` plus its last 4 characters, counted by Unicode code point; it shows no
  leading character (`tests/redact.test.ts`, the maskKey tests). Shipped code does not call it.

The limits are constants defined in `src/redact.ts` (`MIN_SECRET_CHARS`, `MAX_KEY_CHARS`,
`MAX_SEGMENTS_PER_SECRET`, `MAX_REGISTRY_ENTRIES`, `MAX_REGISTRY_CHARS`,
`IN_FLIGHT_SECRETS_PER_SOURCE`, `MAX_LISTED_FAILURES`, `MASK_MIN_LENGTH`,
`MASK_VISIBLE_CHARS`, `MAX_WALK_NODES`); this README restates their values and no test pins
that copy. They are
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
