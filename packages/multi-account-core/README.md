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

- `@kyoli-gam/core`, `opencode-codex-multi-account`, `opencode-anthropic-multi-account`
  and the `claude-code` provider import it directly from `opencode-multi-account-core`
  (the anthropic plugin bundles the `claude-code` provider's source, so the provider uses
  the same package).
- The gateway, the CLI and the `codex-chatgpt` provider use `@kyoli-gam/core`, which
  re-exports: `bearerAuthorization`, `errorMessage`,
  `KeyMaterialError`, `maskKey`, `redactValue`, `reconcileSecrets`, `releaseSecrets`,
  `scrub` and `scrubIfString`. The constants stay here.

Why it exists: on Node 22 the host's own `Headers.set` / `fetch` error embeds the whole
offending header value in its message when the value contains an interior newline, CR or
NUL, so a malformed credential would otherwise reach thrown messages, logs and client
responses. Bun's error carries no such text, which hides the problem there.

- **Registration and lifecycle.** The registry is bound to the credential lifecycle, not a
  growing set. Each holder (an *owner*: an accounts-file path, or one account-table row)
  declares the credentials it currently holds with `reconcileSecrets(owner, values)`; a
  value it no longer lists (rotated out, account removed) is released, and
  `releaseSecrets(owner)` / `releaseSecretsExcept(prefix, liveOwners)` release whole
  owners. A registered string is reference counted across owners, so two holders of one
  value never unregister each other. Owners are reconciled at accounts-file load
  (`readStorageFromDisk`) and after a successful accounts-file write, and in the
  `@kyoli-gam/core` memory and SQLite account stores on create, update and delete (and
  on load of the SQLite table, whose full list also releases rows that no longer exist). A rejected credential is registered
  before it is refused. For each credential the registry holds the value, its JSON-escaped
  form and up to 16 segments (split at any character outside visible ASCII) of at least 8
  characters, so a credential split on a newline is still recognised piece by piece.
  `bearerAuthorization` additionally remembers the last 8 distinct credentials per call-site
  label (`IN_FLIGHT_SECRETS_PER_SOURCE`), so a token that was just refreshed and is not yet
  persisted is scrubbed; a credential a pool owner also holds stays registered.
- **Scrubbing.** `scrub`, `scrubIfString`, `errorMessage` and `redactValue` replace every
  registered value with `[REDACTED]`. `redactValue` walks strings, object keys, `Error`
  objects (message, stack, `cause` chain, `AggregateError` members and own properties),
  maps and sets, with cycle and depth bounds. Beyond the registry, any `Bearer <token>`
  (`Bearer [REDACTED]`), `sk-ant-...` token (`[REDACTED]`) and JWT (`[REDACTED_JWT]`) is
  scrubbed as a backstop. A credential that is neither registered nor in one of those
  shapes is not recognised: the guarantee is "registered live credentials, Bearer values,
  `sk-ant-` tokens and JWTs", not "any secret-looking text". Values shorter than 8
  characters are never registered (they would garble ordinary text) and so are not
  scrubbed. The patterns are linear in the input length (a JWT match must start at a
  token boundary); `tests/redact-redos.test.ts` times 240 KB adversarial inputs.
- **Where it is applied.** Error text is built with `errorMessage(error)` (never
  `error.message` or `String(error)` directly); every `client.app.log(...)` entry is passed
  through `redactValue`; the request audit log (`request_logs`) scrubs every field it
  stores; every `Authorization: Bearer ...` value is built by `bearerAuthorization`; and
  the error text the providers and the gateway put into a client response is scrubbed. An
  upstream response body that is streamed through unread is not scanned.
  `tests/callsite-routing.test.ts` runs a TypeScript scanner over the source of every
  workspace package. It treats every `catch` binding (whatever its name, destructured too),
  every `.catch` / `.then` rejection callback parameter and every error-named parameter as
  a caught error, and fails when such a value is stringified (`.message`, `.stack`,
  `.cause`, `String()`, a template, `+`, `join`) or handed to a log-like call without going
  through the choke point; it also fails on a credential-named value, a `.message` /
  `.stack` / `.detail` or a `.text()` read inside the arguments of an output call
  (`console.*`, `app.log`, stream and socket writes, `new Response`, `jsonResponse`,
  `sendWebSocketError`) that is not scrubbed, on a `Bearer` value built outside `bearerAuthorization`, on a raw value set
  into an `Authorization` / `x-api-key` header, on a `client.app.log` entry that is not
  itself a choke-point call, and on a sink wrapper (`debugLog`, `createRequestLog`) with
  any parameter use that is not scrubbed. It does not see a secret that flows through an
  arbitrarily named non-error variable into a message, nor a value formatted in a
  function other than the one holding the caught binding.
- **Refusal.** A credential must be visible ASCII (0x21-0x7E) and at most 16384
  characters. Reason classes, in precedence order: `too-long`, `control-character` (below
  0x20 or 0x7F: NUL, CR, LF, TAB, DEL), `whitespace` (a space), `non-ascii`. One malformed
  entry refuses the WHOLE store or table (no partial pool, nothing dropped, no fallback).
  The error type depends on the path: loading the accounts file throws `CorruptStorageError`
  with reason `key-material` and the `KeyMaterialError` as its `cause`; writing the accounts
  file, loading or writing the account table, and `bearerAuthorization` throw
  `KeyMaterialError` directly. The message names the source, the zero-based entry index, the
  field and the reason class (at most 10 entries, then "and N more"), never key text. The
  refused file is left untouched and no backup copy of it is written. The same shape check
  refuses a malformed token on write.
- **Bounds and saturation.** The registry holds at most 4096 strings and 1048576 characters
  (1 MiB) in total, and a live credential is never evicted. Registering never throws and
  never refuses a load, a write or `bearerAuthorization` for capacity. If a credential does
  not fit (a bug or hostile input), it stays pending and the registry enters *conservative
  logging mode*: `redactValue` replaces the whole value of every string or object field
  whose name is not in `conservativeLoggingSafeFields` with `[REDACTED]` (numbers,
  booleans and null are kept), so request-log rows lose such fields too. `errorMessage` and
  `scrub` keep working from the registered credentials. One key-free `registry-saturated`
  event is emitted per saturation episode (to `subscribeRegistryEvents` listeners, or as a
  JSON line on stderr when there is none). When a release frees capacity the pending
  credentials are registered and conservative mode ends. The registry is process-global; a
  restart clears it.
- **Mask.** `maskKey` shows nothing of a credential shorter than 16 characters (`****`) and
  otherwise `****...` plus its last 4 characters, counted by Unicode code point; it never
  shows a leading character.

All of these limits are constants in the header comment of `src/redact.ts`
(`MIN_SECRET_CHARS`, `MAX_KEY_CHARS`, `MAX_SEGMENTS_PER_SECRET`, `MAX_REGISTRY_ENTRIES`,
`MAX_REGISTRY_CHARS`, `IN_FLIGHT_SECRETS_PER_SOURCE`, `MAX_LISTED_FAILURES`,
`MASK_MIN_LENGTH`, `MASK_VISIBLE_CHARS`); they are security bounds, not tunables, so there
are no environment overrides.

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
