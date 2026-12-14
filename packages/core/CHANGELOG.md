# @kyoli-gam/core

## 0.0.134

### Patch Changes

- [#109](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/109) [`bcdd3de`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/bcdd3dea909210a45500b667f613818794f8477e) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - The sticky-session admin API handles StickySessionCorruptError typed and stops echoing the corrupt row's key (Azure DevOps [#2967](https://github.com/matthew-dresden/opencode-anthropic-multi-account/issues/2967)).
  
  `POST /admin/sticky-sessions/purge` previously let `StickySessionCorruptError` fall through to the generic 500, whose body carried the raw error message - and the raw sticky key, whose rows persisted under the earlier fallback format embed the last 12 characters of the bearer Authorization header. The purge route now answers with a typed `sticky_session_corrupt` error carrying `corruptCount`, `purged`, and `firstKeyFingerprint` (the sha256 of the full, untruncated key, first 16 hex characters); the raw message, key, and corrupt timestamp never reach the response. Match the fingerprint by hashing the keys listed by `GET /admin/sticky-sessions` the same way, then delete or repair the row. `StickySessionCorruptError` gains the `firstKeyFingerprint` field so hashes are always computed over the full key at the source, never over a truncated one.
  
  `GET /admin/sticky-sessions` marks rows whose `updated_at` is not a canonical ISO-8601 timestamp with `corruptUpdatedAt: true` (counted at the top level as `corruptUpdatedAtCount`) instead of silently mapping the invalid value to age 0 / `expiresAt` null - a corrupt row no longer looks like a fresh one. The marker uses the same predicate as the purge (`isCanonicalIsoTimestamp`, now exported from `@kyoli-gam/core`): parseable and `Date.toISOString()` round-trip equal, so a row the purge refuses to age is exactly a row the list marks, and a repair must write the canonical millisecond form.

- [#97](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/97) [`6b7b4c6`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/6b7b4c6e3e2eb9960141b683f3f6bc1b40bf9ff8) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - A corrupt sticky-session `updated_at` fails loud at purge instead of pinning the session forever (B-W7-139 sub-item 3). The SQLite purge compared `updated_at` as TEXT, so a value like `garbage` sorted above every ISO-8601 timestamp and the row was never purged. The purge now finds rows whose `updated_at` is not a canonical ISO-8601 timestamp, deletes the valid expired rows (in one transaction with the scan), leaves the corrupt rows in place, then throws `StickySessionCorruptError` naming the sticky key, the bounded corrupt value, the count of valid rows purged, and the remediation (delete or repair the named row).
  
  Non-canonical date text (for example `2020-01-01`) is now treated as corrupt too: it was previously text-compared against the cutoff and purged or pinned by accident of sort order. The in-memory store raises the same typed error for a non-canonical `updatedAt`, the error's `key` and value are length-bounded (a truncated key is a prefix to match against `listStickySessions()`, not a verbatim argument for `deleteStickySession`), the corrupt rows are named in a deterministic order, and a failing rollback can no longer mask the original error.
  
  `purgeStickySessions` now throws `StickySessionCorruptError` where it used to return a count, so every caller of `StickySessionRegistry.purgeStickySessions` can now receive it: `AccountPool.purgeStickySessions` (which delegates to the sticky-session store) and the gateway admin route `POST /admin/sticky-sessions/purge`. The gateway route does not handle the error yet. It propagates out of the route handler to the HTTP server's catch-all, which answers with an untyped HTTP 500 `internal_error` response whose message carries the error text (the bounded sticky key and `updated_at` value). The valid expired rows were already deleted and committed before the throw, so a retry does not purge them again. Typed handling of this error in the gateway is a separate follow-up.

- [#91](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/91) [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - The typecheck plane now covers tests repo-wide (B-W7-152): every package's tsconfig include covers `tests/**/*` alongside `src/**/*`, so a type-invalid test file fails `turbo run typecheck` the same way src does — the B-W7-114 bug class (type-broken tests passing CI) is structurally closed.
  
  The gate surfaced 166 pre-existing test type errors; all fixed with minimal behavior-preserving type fixes. The recurring classes: optional-but-always-implemented manager interface methods (`markSuccessAtRevision?` et al.) called directly in tests now carry honest non-null assertions; stale `ReturnType<typeof vi.spyOn<console, "log">>` annotations became `MockInstance<typeof console.log>`; mock objects missing interface members (e.g. `markSuccess` on the codex executor mock) gained the missing `vi.fn()` members; StoredAccount/ManagedAccount fixtures gained their now-required fields; implicit-any callback params got real annotations; the anthropic package's tsconfig adds `allowJs` so tests importing `scripts/*.mjs` helpers typecheck against the implementations' inferred exports; the gateway tsconfig gains the `@kyoli-gam/provider-codex-chatgpt` source path mapping its tests already import through; two src type declarations were corrected without behavior change — the claude-code `CliVersionProbe` test-hook type narrowed to the single call shape the implementation actually invokes (`packages/providers/claude-code/src/cli-version.ts`, type alias only, runtime unchanged), and the cli usage-refresh error logger's provider param widened to the honest `provider: string` label the formatter actually prints (`packages/cli/src/usage-refresh-logging.ts`, declaration only — core's `ProviderId` events remain assignable; nothing changes at runtime).

- [#107](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/107) [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: key text is scrubbed from error text, log entries, request-audit rows and the named client-facing error paths, and a malformed key is refused as a set at load and on write.
  
  On Node 22 the host's own `Headers.set` / `fetch` error embeds the offending header value when it contains a newline, CR or NUL, and the old scrubber (`sanitizeError` in the anthropic plugin) stopped at the first whitespace, so the tail of a multi-line key reached thrown errors, logs, the gateway request log and persisted failure messages. (Checked with Node 22.23.2 and Bun 1.4.5: the Node errors include the value, the Bun errors do not.) One scrubber, `redact.ts` in `opencode-multi-account-core`, replaces it: error text goes through `errorMessage()`, the `client.app.log` entries through `redactValue()`, both request-log stores and the persisted `lastFailureMessage` scrub what they store, and `Authorization: Bearer` values are built by `bearerAuthorization()`. Registered access and refresh tokens, `Bearer <token>` values, `sk-ant-` tokens and signed JWTs are replaced; a string under 8 characters is not registered and a secret in another form is not recognised. Client-facing error text is scrubbed at several sites (the multi-account-core README, "Key material", lists them and says its list is not exhaustive); streamed upstream bodies and the codex-chatgpt chat-completions error objects (`createChatCompletionError`) are known not to be scrubbed. `sanitizeError` is deleted: it was a module-level function in the anthropic plugin's `shared/error-utils.ts` and was not exported from the package entry (which exports only the plugin and the default definition).
  
  A token with a control character, whitespace, a non-ASCII character or more than 16384 characters is now refused as a set. Loading the accounts file throws `CorruptStorageError` with the new reason `key-material` (its `cause` is a `KeyMaterialError`; the refused file is left in place and no backup copy is written). Reading the `@kyoli-gam/core` SQLite account table, creating or updating an account in either `@kyoli-gam/core` store, writing the accounts file, and `bearerAuthorization()` throw `KeyMaterialError` directly. New failure modes: a store that already holds such a token now fails to load (the accounts file, the SQLite table) until the token is fixed, and the create, update and write paths and `bearerAuthorization()` now throw for such a token. The `assertKeyShapes` refusals (the load and write checks) name the source, the zero-based index, the field and the reason class (at most 10 entries, then "and N more") with no key text; the `bearerAuthorization()` error names the source and the reason class (no index, no field list).
  
  The scrubber's registry follows the credential lifecycle: an accounts file and an account row declare the tokens they hold, a rotated-out or removed token is released, and a value held by two owners is reference counted. Registering is not refused for capacity. If the registry bound (4096 strings or 1 MiB) is reached, the credential that does not fit is pending (it is not matched by the scrubber on its own until capacity frees; a form it shares with a registered credential is matched), logging replaces the string and object fields outside a short allowlist with `[REDACTED]` (in request-log rows that includes `model`, `accountId`, `sessionKey` and `message`), and one `registry-saturated` event is emitted per episode. A live credential is not evicted to make room (the exception: the oldest in-flight entries beyond 8 per call-site label are dropped).
  
  The gateway's session-affinity fallback key changes from `fallback:<last 12 characters of the Authorization header>:<model>` to `fallback:<first 16 hex characters of the SHA-256 of the header>:<model>`, so the key holds a hash of the header and not the header text. Sticky sessions persisted under the old format are orphaned once (affinity re-forms on the next request; the old `sticky_sessions` rows stay until the purge, delete or clear admin endpoints remove them), and `request_logs` rows written before this change keep the old suffix until `POST /admin/request-logs/clear`. A gateway client key must be high-entropy, because the fingerprint is an unsalted, truncated hash.
  
  Public API: additive. `opencode-multi-account-core` exports the `redact` module (scrubber, registry, `KeyMaterialError`, the constants) and `accountKeyEntries`, and `@kyoli-gam/core` re-exports seven of those names. The `CorruptStorageReason` union gains `"key-material"`: that is an additive change to the type, but a consumer that switches exhaustively on it needs a new case. No package-entry export is removed. The exported `CorruptStorageError` constructor options gain an optional `detail` field (additive); no other exported signature changed (`sanitizeError`, above, was not an export).
  
  Not covered: values under 8 characters, unsigned JWTs and secrets in other shapes; the call-site scanner (`tests/callsite-routing.test.ts`) checks the call-site shapes it can see and lists the evasions it does not catch.
- Updated dependencies [[`9d748f7`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9d748f771715e94e11e50a78a21abfceaab22c68), [`1553812`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/15538123f68f5178e9f675faaff92202d2bc80d8), [`a20fffa`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/a20fffa6d0a9de0d155a2b49b0b81b6cfacc06c2), [`113d3e0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/113d3e04fcce0913a6a32e6031509df9d7cc3b8e), [`c168f93`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/c168f93e983865d2fe033cd844483650119de4b4), [`ed18b02`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/ed18b02f95efba6fec67297b781fefea48c5ae66), [`3b5a848`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/3b5a84832c08468073000bf547fb480f80ac5e0a), [`9c13b42`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9c13b42e87f54153eae979bf73fce1d049bba5fc), [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65), [`68842f0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/68842f01f746fa03dd48297e1df8da496e9985d2), [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140)]:
  - opencode-multi-account-core@0.3.68

## 0.0.133

### Patch Changes

- Updated dependencies [[`fc15f0a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/fc15f0a3e05acc02b6f6b0f1c91e7f09657e39f7)]:
  - opencode-multi-account-core@0.3.67

## 0.0.132

### Patch Changes

- Updated dependencies [[`57176d2`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/57176d2678b024e286a86c79681d81804a09af36)]:
  - opencode-multi-account-core@0.3.66

## 0.0.131

### Patch Changes

- [`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Test plane: the type-invalid account-status fixture is corrected (B-W7-114) and the model-catalog 5xx-to-fallback path is pinned by test (B-W7-117 residual).
- Updated dependencies [[`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f)]:
  - opencode-multi-account-core@0.3.65

## 0.0.130

### Patch Changes

- Updated dependencies [[`9851ff1`](https://github.com/other-yuka/kyoli-gam/commit/9851ff1cf435221ed077682e36a6e35b2eea0196)]:
  - opencode-multi-account-core@0.3.64

## 0.0.129

### Patch Changes

- [`846be77`](https://github.com/other-yuka/kyoli-gam/commit/846be77f4fd4622545c382febc27f88da15bf006) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - A signal-less non-ok upstream response with transport-class status (>= 500, outside 401/403/429) now records a transport-classified failure in the account ledger (B-W7-81); the response still propagates to the caller unchanged. Deliberately-benign compact verdicts (masked previous_response_not_found, budget exhaustion) now carry explicit neutral signals and the transport ledger respects them; real transport failures still record.
- Updated dependencies [[`846be77`](https://github.com/other-yuka/kyoli-gam/commit/846be77f4fd4622545c382febc27f88da15bf006)]:
  - opencode-multi-account-core@0.3.63

## 0.0.128

### Patch Changes

- [`83432b3`](https://github.com/other-yuka/kyoli-gam/commit/83432b3ffcfd7442582ddfb10ec8fe1fe9a85194) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the remaining five silent-failure mediums surface typed and loud (B-W7-81 partial/82/83/105/106)
  
  A transport failure (a non-ok response carrying no failure signal) fell through every failure-ledger branch unrecorded - it now records a transport classification; an explicitly-set invalid KYOLI_PORT silently started the gateway on the default port - it now fails typed naming the value; the model-catalog's fallback swap on a zero-model upstream was silent - it now announces the fallback on the error channel; the dashboard rendered a malformed success (200 without the expected payloads) as an empty dashboard indistinguishable from no accounts - it now names the missing payloads in the error banner; the codex OAuth callback server threw unhandled rejections on malformed request URLs, hanging the browser - the callback now answers a typed 400.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.62

## 0.0.127

### Patch Changes

- Updated dependencies [[`2455330`](https://github.com/other-yuka/kyoli-gam/commit/2455330fdb4fd1e438ad0c7c7b066772cefcdefc)]:
  - opencode-multi-account-core@0.3.61

## 0.0.126

### Patch Changes

- [`9581d0f`](https://github.com/other-yuka/kyoli-gam/commit/9581d0fc7922f4881f0102674f868c957adaf1b1) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the multi-account-core migration/bootstrap/pool-config/lock silent failures surface typed and loud (B-W7-70/B-W7-71/B-W7-72/B-W7-73 closed)
  
  Four silent paths in the shared multi-account core could eat real failures and hand the caller a lie. The auth.json migration read swallowed every fs error and every corrupt shape into "nothing to migrate" (B-W7-70) - an unreadable or corrupt auth.json now rejects with a typed AuthMigrationReadError naming the path, the reason class ("unreadable" / "corrupt", fragment-free parse position only), and remediation; only a MISSING auth.json (ENOENT) reads as "nothing to migrate", because reporting nothing-to-migrate while the file holds real credentials strands them at first use with no signal anywhere, and entry-level gaps (no matching provider key, non-oauth entry, empty refresh) keep the legitimate `false` contract. The native plugin's bootstrap sync read auth.json through the same swallow-everything catch (B-W7-71) - a corrupt or unreadable file read as "no auth" and the sync then OVERWROTE the file's provider entry with the stored account, a misread that destroys on-disk credentials; the read now rejects with a typed BootstrapAuthReadError BEFORE the overwrite decision (the corrupt bytes are never clobbered by the failed sync either), while a well-formed file that simply holds no entry for the provider keeps the legitimate overwrite path. The pool/chain config source resolution swallowed the project-config probe's errors (B-W7-72) - any non-ENOENT failure (EACCES, ENOTDIR, ...) silently switched the config source from the project file to the global file, running the plugin on a different pool/chain configuration with zero indication; only a MISSING project config (ENOENT) falls through to the global file now, every other probe failure rejects naming the project path and the fs error code ("the config source is NOT silently switched"). The cross-process claims lock's acquire loop swallowed stat/rm failures on the existing lock in one catch (B-W7-73) - a stale lock that could not be inspected or cleared spun the unbounded for(;;) forever and writeClaim hung with no indication and no cause anywhere; the stale-break now fails typed with the landed LockAcquisitionError (reused from file-lock, B-W7-63's idiom) carrying the true cause, while the benign races (the lock vanishing between EEXIST and stat, another owner releasing or re-locking mid-removal) still retry quietly - the unbounded wait itself remains the cross-process contract for a LIVE lock held elsewhere, and the hang-forever-on-unremovable-stale-lock class is closed.
  
  Changeset covers the multi-account-core area per the PR-48/PR-34 core-area precedent (the same changed package): the fixed versioning trio by the changeset `fixed` config (core + anthropic + codex travel with multi-account-core), plus the @kyoli-gam cascade (gateway depends on @kyoli-gam/core which depends on multi-account-core; cli depends on gateway and core), which is why it is the mechanically-complete x6 and not the PR-26 mixed x3.
- Updated dependencies [[`9581d0f`](https://github.com/other-yuka/kyoli-gam/commit/9581d0fc7922f4881f0102674f868c957adaf1b1), [`a023c76`](https://github.com/other-yuka/kyoli-gam/commit/a023c7605a9ee48ef917eb9245109fd65dc211ea)]:
  - opencode-multi-account-core@0.3.60

## 0.0.125

### Patch Changes

- Updated dependencies [[`d516f72`](https://github.com/other-yuka/kyoli-gam/commit/d516f7267bf4dbdc342a4a3e5789075cc05518d0)]:
  - opencode-multi-account-core@0.3.59

## 0.0.124

### Patch Changes

- Updated dependencies [[`6fe51c8`](https://github.com/other-yuka/kyoli-gam/commit/6fe51c8a55b2d797e2432b9fa53b529cb410bd0d)]:
  - opencode-multi-account-core@0.3.58

## 0.0.123

### Patch Changes

- Updated dependencies [[`f327938`](https://github.com/other-yuka/kyoli-gam/commit/f3279383f8839c40841d94cd01e18b7229a49c6c)]:
  - opencode-multi-account-core@0.3.57

## 0.0.122

### Patch Changes

- Updated dependencies [[`6cf822d`](https://github.com/other-yuka/kyoli-gam/commit/6cf822dff3c7f0b0d56e1a82f17199015ce4405c)]:
  - opencode-multi-account-core@0.3.56

## 0.0.121

### Patch Changes

- [`d691b43`](https://github.com/other-yuka/kyoli-gam/commit/d691b4314554694b3c109de7f79e521f8fdfae92) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the multi-account-core storage/claims/locks silent failures surface typed and loud (B-W7-59/B-W7-60/B-W7-61/B-W7-62/B-W7-63/B-W7-64/B-W7-65/B-W7-68 closed)
  
  Eight silent paths in the shared multi-account core could eat real failures and hand the caller a lie. The cross-process claims read swallowed every fs error and every corrupt shape into "no claims" (B-W7-59) - an EACCES or corrupt claims file now rejects with a typed ClaimsReadError naming path, reason class ("unreadable" / "parse"), and remediation; only a MISSING file reads as no-claims, because reading "no claims" while another process holds a live claim is the double-booking class. markAuthFailure ignored mutateStorageIfCredentialsMatch's boolean (B-W7-60) - a concurrent credential rewrite legitimately wins the race and the drop stays (applying a stale failure marker to re-authed credentials would be wrong), but it is no longer silent: the drop logs loud with the uuid and the verification instruction. The corrupt-storage pre-failure backup swallowed its own write failure (B-W7-61) - the backup summary is now carried on the CorruptStorageError (backupFailure field + message note: the original bytes remain in place, copy them manually before any repair) instead of losing the only recovery evidence invisibly. The directory lock's lease renewal swallowed utimes failures (B-W7-62) - a stolen or removed lease now fails the held work with a typed LockLeaseLostError (the critical section is no longer protected; the holder must not proceed unguarded; the work itself is not aborted - the holder learns typed and decides). removeIfStale swallowed its own failures (B-W7-63) - a stale lock that cannot be inspected or cleared (EACCES, ...) fails fast with a typed LockAcquisitionError carrying the true cause instead of burning every retry into the generic "Failed to acquire lock"; benign races (ENOENT / ENOTEMPTY / EEXIST - lock vanished or another owner re-locked mid-removal) still retry quietly. The executor's revocation check swallowed body-read failures into "not revoked" (B-W7-64) - a failed check now fails the attempt loud (console.error + toast) and routes through markAuthFailure, never success bookkeeping; a first-pass 403 that is not recognized as a revocation now logs loud before its success bookkeeping (the bookkeeping contract itself is pinned by the dependent executor suites and stays until the owning lane flips it - disclosed). A uuid-less (corrupt) account row silently burned retry iterations (B-W7-65) - the skip now logs and toasts loud and the exhausted-retries message names the corrupt-row skips alongside network errors. addAccount's three no-op paths were silent (B-W7-68) - credentials without a refresh token throw a typed AddAccountError; a duplicate refresh token (cache or store level) resolves a typed AddAccountResult ({added: false, reason}) and logs loud; the store's addAccount returns whether it inserted; callers (the auth handlers still count-comparing) keep compiling and behaving, and can now read the outcome instead of probing.
  
  Changeset covers the multi-account-core area per the PR-34 precedent (the same changed package): the fixed versioning trio by the changeset `fixed` config (core + anthropic + codex travel with multi-account-core), plus the @kyoli-gam cascade (gateway depends on @kyoli-gam/core which depends on multi-account-core; cli depends on gateway and core), which is why it is the mechanically-complete x6 and not the PR-26 mixed x3.
- Updated dependencies [[`d691b43`](https://github.com/other-yuka/kyoli-gam/commit/d691b4314554694b3c109de7f79e521f8fdfae92)]:
  - opencode-multi-account-core@0.3.55

## 0.0.120

### Patch Changes

- Updated dependencies [[`0bea164`](https://github.com/other-yuka/kyoli-gam/commit/0bea164063fec4ea46dca01e9b5f0ccd1ead24ce)]:
  - opencode-multi-account-core@0.3.54

## 0.0.119

### Patch Changes

- Updated dependencies [[`c0a73e7`](https://github.com/other-yuka/kyoli-gam/commit/c0a73e71c8601d21ca8043d2cec863e3f209e474), [`b2e0bf2`](https://github.com/other-yuka/kyoli-gam/commit/b2e0bf260d98635490b2e46d88b2d218705eb47c)]:
  - opencode-multi-account-core@0.3.53

## 0.0.118

### Patch Changes

- Updated dependencies [[`4fd9734`](https://github.com/other-yuka/kyoli-gam/commit/4fd973429f5674756c9303a8b76ee561825392a2), [`a366669`](https://github.com/other-yuka/kyoli-gam/commit/a366669eb791d79d46940fdf1c3fcd45f1202f63)]:
  - opencode-multi-account-core@0.3.52

## 0.0.117

### Patch Changes

- [`df13a0c`](https://github.com/other-yuka/kyoli-gam/commit/df13a0c32c9de87f16baabc6c38dbd56a7e063c3) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the raw-parse-message doctrine lands repo-wide - error surfaces name path, cause-class, remediation; raw parse-message fragments of file content never reach a surface
  
  JSON.parse failures were still handing V8's raw error message to error surfaces at five file-content sites and one credential-bearing response site. V8 parse errors quote a window of the input verbatim, so any `${error.message}` carries file content into logs/stderr - whatever that file later holds (file content drifts toward secrets; the surface cannot know tomorrow's schema). The plugin config (load and one-field update), the pool/chain config, the OpenCode account-import source, and the OAuth override file now fail with the fragment-free form: path + cause-class ("not valid JSON") + the sanitized parse position + the remediation. `opencode install` no longer lets a raw SyntaxError escape from a malformed opencode.json or auth.json - the auth file is credential-bearing, and the escaped parser message quoted a window of its content - those now fail typed with the same fragment-free form. The Anthropic token endpoint's invalid-JSON error no longer echoes the response body (`body=`/`details=`) - a malformed token response can carry credential material - and names url + cause-class + position + remediation instead. The parse-position extraction everywhere is now tail-anchored to V8's message-final "at position N (line L column C)" so payload digits the parser echoes verbatim (a file reading "position 4242" near the corruption) can never masquerade as a parser position; the helper lives in the new dependency-free `parse-error.ts` in multi-account-core and is byte-consistently mirrored in cli and anthropic-multi-account (no dependency between the packages). fs errno strings (ENOENT/EACCES) keep their interpolations - they name no file content. Deliberate provider-message FIELD extraction (e.g. the 429 enricher) is unchanged.
- Updated dependencies [[`df13a0c`](https://github.com/other-yuka/kyoli-gam/commit/df13a0c32c9de87f16baabc6c38dbd56a7e063c3)]:
  - opencode-multi-account-core@0.3.51

## 0.0.116

### Patch Changes

- [`37e2c50`](https://github.com/other-yuka/kyoli-gam/commit/37e2c508ba2f9b02f55b047c2d7cec5e29c462b8) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: corrupt account rows and failed schema migrations fail typed and loud, never silent (B-W7-35/B-W7-36 closed)
  
  A SQLite account row whose credentials_json or metadata_json column did not hold a JSON object was silently coerced to an empty record: the account loaded with garbage-or-empty credentials and only failed much later as an unexplained 401. Row parsing now throws a typed CorruptAccountRowError naming the account id, provider, kind, and the offending column, with a redacted parse-error summary (position only) as the cause - the raw parser message can embed payload fragments and is never surfaced; well-formed but non-object values (arrays, scalars, null) fail the same way instead of coercing. Separately, the schema migration wrapped every ALTER TABLE in a bare catch whose only justification was the duplicate-column steady state, so a locked database or an IO error was swallowed and the migration silently never happened; column absence is now detected by inspection (pragma table_info, the pattern request-logs.ts already uses) and ALTER TABLE failures propagate loud.
- Updated dependencies [[`37e2c50`](https://github.com/other-yuka/kyoli-gam/commit/37e2c508ba2f9b02f55b047c2d7cec5e29c462b8)]:
  - opencode-multi-account-core@0.3.50

## 0.0.115

### Patch Changes

- Updated dependencies [[`bc1b54a`](https://github.com/other-yuka/kyoli-gam/commit/bc1b54ad09ed244140d27210bab98e19a2df3bf3), [`ed6644b`](https://github.com/other-yuka/kyoli-gam/commit/ed6644bd3b9586ce9a3e29f8cef37263d5b3af53)]:
  - opencode-multi-account-core@0.3.49

## 0.0.114

### Patch Changes

- [`d11e7ac`](https://github.com/other-yuka/kyoli-gam/commit/d11e7ac666ead8ae9be243fd696c54ba5445b8fd) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the scheduled usage refresh observes its result and emits failures loud (B-W7-33/B-W7-34 closed)
  
  A scheduled refresh cycle discarded its outcome: a crash escaped as an unhandled rejection and the cycle died with nothing emitted anywhere. The cycle now observes its result - failures surface on the error channel naming the failed and checked counts and the stale-snapshot consequence, a crash surfaces with its cause, and the schedule re-arms either way. The refresh error handler was optional and the default configuration wired nothing, so a failed refresh emitted nothing while the account's usage data silently aged; the default handler now emits the account, provider, status, and cause on the error channel, and callers wiring their own handler are unchanged.
- Updated dependencies [[`d11e7ac`](https://github.com/other-yuka/kyoli-gam/commit/d11e7ac666ead8ae9be243fd696c54ba5445b8fd)]:
  - opencode-multi-account-core@0.3.48

## 0.0.113

### Patch Changes

- Updated dependencies [[`2c57d58`](https://github.com/other-yuka/kyoli-gam/commit/2c57d582b76e6b4aa31ef10d97371310fe6e6a39)]:
  - opencode-multi-account-core@0.3.47

## 0.0.112

### Patch Changes

- Updated dependencies [[`83ce963`](https://github.com/other-yuka/kyoli-gam/commit/83ce963fd4072471a7672453c32752bf6a639636)]:
  - opencode-multi-account-core@0.3.46

## 0.0.111

### Patch Changes

- [`c9d7c39`](https://github.com/other-yuka/kyoli-gam/commit/c9d7c3971e0a3da4030930a2779b4f2e153f0ba9) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: background refresh, executor network errors, and the OAuth browser spawn surface loud (B-W7-28/B-W7-29/B-W7-30 closed)
  
  A proactive-refresh crash was visible only with debug:true - tokens silently expired toward expiry with no visible cause; the crash and the failed auth-failure persist now land on the error channel naming the consequence. The executor's network-error path continued on the next account with only a quiet_mode-suppressed TUI toast, and the exhausted-retries message blamed "auth errors, rate limits, or token issues" even when every observed failure was a network error; network errors now always surface on the error channel and the exhausted message names the observed network causes. The Codex OAuth browser spawn discarded the exec error callback, so a missing/broken browser binary sat silently under a five-minute callback wait; the failure now logs immediately with the command, the cause, and the URL to open by hand.
- Updated dependencies [[`c9d7c39`](https://github.com/other-yuka/kyoli-gam/commit/c9d7c3971e0a3da4030930a2779b4f2e153f0ba9)]:
  - opencode-multi-account-core@0.3.45

## 0.0.110

### Patch Changes

- [`f7354a4`](https://github.com/other-yuka/kyoli-gam/commit/f7354a4b95bbfb0d5fb38e4311f0b186484a7618) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: config load/update and pool/chain config failures fail typed, never silently degrade (B-W7-21/B-W7-22/B-W7-23 closed)
  
  An unreadable, malformed, or schema-invalid plugin config silently became the defaults - quietly turning off claims, quotas, and refresh; it now fails typed naming the path and the cause (a missing file stays a legitimate fresh-install default). A one-field config update over a corrupt or unreadable file silently rewrote the whole file with only that field, destroying the rest; the update now refuses typed and leaves the file untouched. Pool/chain config parse or validation errors silently loaded as "no pools, no chains" - cascade failover off with zero indication; they now fail typed (a missing file stays legitimately empty).

- [`f181f13`](https://github.com/other-yuka/kyoli-gam/commit/f181f132db5afc98379df95bf290bc361d86531e) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the claim and persistence background writes surface failures loud, never silently (B-W7-24/B-W7-25/B-W7-26/B-W7-27 closed)
  
  A failed cross-process claim write was swallowed inside writeClaim itself, so the write resolved as-if-held and two processes could take the same account; it now rejects typed. The manager's fire-and-forget persistence writes - the claim write, the active-account persistence, the OpenCode auth sync, and the OpenCode auth clear - discarded every rejection with catch(() => {}), so stale or expired credentials silently persisted and memory diverged from disk on failure; every rejection now surfaces loud on the error channel naming the operation and the cause (the writes stay fire-and-forget by design - selection never blocks on persistence - but a failure is never silently ignored).
- Updated dependencies [[`f7354a4`](https://github.com/other-yuka/kyoli-gam/commit/f7354a4b95bbfb0d5fb38e4311f0b186484a7618), [`f181f13`](https://github.com/other-yuka/kyoli-gam/commit/f181f132db5afc98379df95bf290bc361d86531e)]:
  - opencode-multi-account-core@0.3.44

## 0.0.109

### Patch Changes

- Updated dependencies [[`314c630`](https://github.com/other-yuka/kyoli-gam/commit/314c63000499b4e39831cc6fed833ca661a95996)]:
  - opencode-multi-account-core@0.3.43

## 0.0.108

### Patch Changes

- [`508be3b`](https://github.com/other-yuka/kyoli-gam/commit/508be3b4cceb686e0b0e046c2490ae3cab7a2b8e) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: gateway websocket errors and failed sends surface typed, never silently degrade (B-W7-18/B-W7-19 closed)
  
  A socket error was repackaged as a clean close with no code, reason, or log; it now surfaces as a typed error message carrying the cause, and the Claude bridge answers it with a typed failure frame plus a 1011 close. A send over a non-OPEN socket silently discarded the data, leaving clients hanging on chunks that never arrived; sends over a dead socket now fail typed. The codex relay tears down its upstream on a client transport error instead of treating it as data.
- Updated dependencies [[`508be3b`](https://github.com/other-yuka/kyoli-gam/commit/508be3b4cceb686e0b0e046c2490ae3cab7a2b8e)]:
  - opencode-multi-account-core@0.3.42

## 0.0.107

### Patch Changes

- Updated dependencies [[`2c897e3`](https://github.com/other-yuka/kyoli-gam/commit/2c897e3fb7bf063f95af04869053053b131cf449), [`10fc89a`](https://github.com/other-yuka/kyoli-gam/commit/10fc89a2baa953a0f2fb31d9db84f15ee7a7c8f3)]:
  - opencode-multi-account-core@0.3.41

## 0.0.106

### Patch Changes

- Updated dependencies [[`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807), [`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807)]:
  - opencode-multi-account-core@0.3.40

## 0.0.105

### Patch Changes

- Updated dependencies [[`456ca46`](https://github.com/other-yuka/kyoli-gam/commit/456ca467f8523beccccc528551376093ee1ae9fe)]:
  - opencode-multi-account-core@0.3.39

## 0.0.104

### Patch Changes

- Updated dependencies [[`a364cd1`](https://github.com/other-yuka/kyoli-gam/commit/a364cd1d523628e420f2cd50895dac963e083382)]:
  - opencode-multi-account-core@0.3.38

## 0.0.103

### Patch Changes

- Updated dependencies [[`df183ea`](https://github.com/other-yuka/kyoli-gam/commit/df183ead01b70de708f5ddaaccf83dc56c9544b5)]:
  - opencode-multi-account-core@0.3.37

## 0.0.102

### Patch Changes

- Updated dependencies [[`0ca7d81`](https://github.com/other-yuka/kyoli-gam/commit/0ca7d81b76dd3ef8aebc8b85ce171b71cd7592ec)]:
  - opencode-multi-account-core@0.3.36

## 0.0.101

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.34

## 0.0.100

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.33

## 0.0.99

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.32

## 0.0.98

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.31

## 0.0.97

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.30

## 0.0.96

### Patch Changes

- [#453](https://github.com/other-yuka/kyoli-gam/pull/453) [`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086) Thanks [@other-yuka](https://github.com/other-yuka)! - Use active quota windows, provider utilization claims, and distinct Retry-After cooldowns for Claude rate limits. Prevent stale success and usage results from restoring cleared limits across shared and gateway account paths.
- Updated dependencies [[`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086)]:
  - opencode-multi-account-core@0.3.29

## 0.0.95

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.28

## 0.0.94

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.27

## 0.0.93

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.26

## 0.0.92

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.25

## 0.0.91

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.24

## 0.0.90

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.23

## 0.0.89

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.22

## 0.0.88

### Patch Changes

- [#428](https://github.com/other-yuka/kyoli-gam/pull/428) [`243e633`](https://github.com/other-yuka/kyoli-gam/commit/243e63336ca96f8297abc188135b6d1da548ee16) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve terminal bridge failures and protect OAuth and usage refreshes from
  overwriting concurrent account credentials.

## 0.0.87

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.21

## 0.0.86

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.20

## 0.0.85

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.19

## 0.0.84

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.18

## 0.0.83

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.17

## 0.0.82

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.16

## 0.0.81

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.15

## 0.0.80

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.14

## 0.0.79

### Patch Changes

- [#403](https://github.com/other-yuka/kyoli-gam/pull/403) [`a77312b`](https://github.com/other-yuka/kyoli-gam/commit/a77312b5555dde5d078d27b106d507e5d4ef3692) Thanks [@other-yuka](https://github.com/other-yuka)! - Reject unsupported Codex request fields, preserve terminal stream failures, and
  keep concurrent account metadata when runner credentials refresh.

## 0.0.78

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.13

## 0.0.77

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.12

## 0.0.76

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.11

## 0.0.75

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.10

## 0.0.74

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.9

## 0.0.73

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.8

## 0.0.72

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.7

## 0.0.71

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.6

## 0.0.70

### Patch Changes

- Updated dependencies [[`18657a4`](https://github.com/other-yuka/kyoli-gam/commit/18657a4629db1bcdf03eedb72c130bb33a7cfcaa)]:
  - opencode-multi-account-core@0.3.5

## 0.0.69

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.4

## 0.0.68

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.3

## 0.0.67

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.2

## 0.0.66

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.1

## 0.0.65

### Patch Changes

- Updated dependencies [[`d07f85f`](https://github.com/other-yuka/kyoli-gam/commit/d07f85f5068b8e8403c44931d7221c4ee8335566)]:
  - opencode-multi-account-core@0.3.0

## 0.0.64

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.127

## 0.0.63

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.126

## 0.0.62

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.125

## 0.0.61

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.124

## 0.0.60

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.123

## 0.0.59

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.122

## 0.0.58

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.121

## 0.0.57

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.120

## 0.0.56

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.119

## 0.0.55

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.118

## 0.0.54

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.117

## 0.0.53

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.116

## 0.0.52

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.115

## 0.0.51

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.114

## 0.0.50

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.113

## 0.0.49

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.112

## 0.0.48

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.111

## 0.0.47

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.110

## 0.0.46

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.109

## 0.0.45

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.108

## 0.0.44

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.107

## 0.0.43

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.106

## 0.0.42

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.105

## 0.0.41

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.104

## 0.0.40

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.103

## 0.0.39

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.102

## 0.0.38

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.101

## 0.0.37

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.100

## 0.0.36

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.99

## 0.0.35

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.98

## 0.0.34

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.97

## 0.0.33

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.96

## 0.0.32

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.95

## 0.0.31

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.94

## 0.0.30

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.93

## 0.0.29

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.92

## 0.0.28

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.91

## 0.0.27

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.90

## 0.0.26

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.89

## 0.0.25

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.88

## 0.0.24

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.87

## 0.0.23

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.86

## 0.0.22

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.85

## 0.0.21

### Patch Changes

- Updated dependencies [[`67b3b4e`](https://github.com/other-yuka/kyoli-gam/commit/67b3b4efef3426c56b8212b6256e4d5151375393)]:
  - opencode-multi-account-core@0.2.84

## 0.0.20

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.83

## 0.0.19

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.82

## 0.0.18

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.81

## 0.0.17

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.80

## 0.0.16

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.79

## 0.0.15

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.78

## 0.0.14

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.77

## 0.0.13

### Patch Changes

- Updated dependencies [[`5316308`](https://github.com/other-yuka/kyoli-gam/commit/5316308e39370da3bdf473615c70c5acfa104b04)]:
  - opencode-multi-account-core@0.2.76

## 0.0.12

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.75

## 0.0.11

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.74

## 0.0.10

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.73

## 0.0.9

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.72

## 0.0.8

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.71

## 0.0.7

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.70

## 0.0.6

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.69

## 0.0.5

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.68

## 0.0.4

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.67

## 0.0.3

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.66

## 0.0.2

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.65

## 0.0.1

### Patch Changes

- Updated dependencies [[`3d7669a`](https://github.com/other-yuka/kyoli-gam/commit/3d7669ad95da945d24a83d90d62fbfd22ac82430)]:
  - opencode-multi-account-core@0.2.64
