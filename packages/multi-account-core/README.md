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
  retained to a bounded set) before the typed failure. Only the
  explicit `clear()`/delete-all path rewrites the store, and it
  read-first guards so a corrupt file refuses even there.

## Key material

`src/redact.ts` is the one place credentials (OAuth access and refresh tokens, and the
`Authorization` value built from them) are scrubbed, masked and refused. Every other
package imports it (the gateway, the CLI and the providers through `@kyoli-gam/core`,
which re-exports its functions; the constants stay here).

Why it exists: on Node 22 the host's own `Headers.set` / `fetch` error embeds the whole
offending header value in its message when the value contains an interior newline, CR or
NUL, so a malformed credential would otherwise reach thrown messages, logs and client
responses. Bun's error carries no such text, which hides the problem there.

- **Registration.** A credential becomes known to the scrubber when it enters the process:
  at storage load (`readStorageFromDisk`), at account-table load and write (`@kyoli-gam/core`
  stores), and when an `Authorization` value is built (`bearerAuthorization`). A rejected
  credential is registered before it is refused. For each credential the registry also
  holds its JSON-escaped form and up to 16 segments (split at any character outside
  visible ASCII) of at least 8 characters, so a credential split on a newline is still
  recognised piece by piece.
- **Scrubbing.** `scrub`, `scrubIfString`, `errorMessage` and `redactValue` replace every
  registered value with `[REDACTED]`. `redactValue` walks strings, object keys, `Error`
  objects (message, stack, `cause` chain, `AggregateError` members and own properties),
  maps and sets, with cycle and depth bounds. Beyond the registry, any `Bearer <token>`,
  `sk-ant-...` token and JWT is scrubbed as a backstop. A credential that is neither
  registered nor in one of those shapes is not recognised: the guarantee is "registered
  credentials, Bearer values, `sk-ant-` tokens and JWTs", not "any secret-looking text".
  Values shorter than 8 characters are never registered (they would garble ordinary text)
  and so are not scrubbed.
- **Where it is applied.** Error text is built with `errorMessage(error)` (never
  `error.message` or `String(error)` directly); every `client.app.log(...)` entry is passed
  through `redactValue`; the request audit log (`request_logs`) scrubs every field it
  stores; and every `Authorization: Bearer ...` value is built by `bearerAuthorization`.
  `tests/callsite-routing.test.ts` discovers these sites from the TypeScript sources of
  every workspace package and fails when one is not routed.
- **Refusal at load.** A credential must be visible ASCII (0x21-0x7E) and at most 16384
  characters. Reason classes, in precedence order: `too-long`, `control-character` (below
  0x20 or 0x7F: NUL, CR, LF, TAB, DEL), `whitespace` (a space), `non-ascii`. One malformed
  entry refuses the WHOLE store or table (no partial pool, nothing dropped, no fallback):
  `CorruptStorageError` with reason `key-material` for the accounts file, `KeyMaterialError`
  for the account table and for a single header value. The message names the source, the
  zero-based entry index, the field and the reason class (at most 10 entries, then "and N
  more"), never key text. The refused file is left untouched and no backup copy of it is
  written. The same check refuses a malformed token on write.
- **Bounds.** The registry holds at most 4096 strings and 1048576 characters (1 MiB) in
  total and never evicts (evicting a live credential would let it leak). A credential that
  would exceed either bound registers nothing and is refused with a `KeyMaterialError`
  (`registry-full`) naming the bound and the index; restart the host to clear the registry.
- **Mask.** `maskKey` shows nothing of a credential shorter than 16 characters (`****`) and
  otherwise `****...` plus its last 4 characters, counted by Unicode code point; it never
  shows a leading character.

All of these limits are constants in the header comment of `src/redact.ts`
(`MIN_SECRET_CHARS`, `MAX_KEY_CHARS`, `MAX_SEGMENTS_PER_SECRET`, `MAX_REGISTRY_ENTRIES`,
`MAX_REGISTRY_CHARS`, `MAX_LISTED_FAILURES`, `MASK_MIN_LENGTH`, `MASK_VISIBLE_CHARS`);
they are security bounds, not tunables, so there are no environment overrides.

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
