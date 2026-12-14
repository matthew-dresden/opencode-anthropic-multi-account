# @kyoli-gam/cli

## 0.0.140

### Patch Changes

- [#104](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/104) [`9c13b42`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9c13b42e87f54153eae979bf73fce1d049bba5fc) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: the opencode and codex smoke children started by the `kyoli` CLI are always reaped with their whole process group (B-W7-151 follow-up).
  
  `kyoli doctor opencode --run` and `kyoli doctor codex --e2e` (`--opencode`, `--codex-cli`, `--codex-cli-tools`) each had a private copy of an `execFileWithTimeout` that, on a timeout, sent SIGTERM (then SIGKILL after one second) to the direct child only and rejected without waiting for it to exit. A descendant the child left behind, or one that ignored SIGTERM, survived forever, and after a clean or non-zero exit any descendant survived as well. The two copies are replaced by one shared `execFileWithTimeout` (`packages/cli/src/exec-file.ts`) built on the claude capture engine from the earlier B-W7-151 fix: the child runs in its own process group (POSIX), the call settles only after the child has exited, and the group is ended on every path (timeout: SIGTERM then SIGKILL after the bounded grace, with stragglers SIGKILLed as soon as the child exits; clean or non-zero exit: leftovers SIGKILLed immediately; parent exit or SIGINT, SIGTERM or SIGHUP: every live group SIGKILLed immediately). `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (default 2000) now also bounds the SIGTERM-to-SIGKILL grace for these smoke children; before, the grace was a fixed one second. The messages and output handling callers rely on are unchanged for the paths that existed before: `Command timed out after <N>ms: ...`, `Command failed with code N|signal X: ...`, the spawn-error message, the complete untruncated stdout and stderr on timeout and non-zero-exit rejections, and the `Database migration complete` retry.
  
  One new failure mode: a set-but-malformed `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (anything other than a non-negative integer of at most 2147483647 milliseconds, including an empty string) now makes the smoke checks fail before any child is spawned, with an `ExecFileError` whose message names the variable and whose `cause` is the engine's typed error (empty stdout and stderr). Any other engine failure (a spawn failure, a failed termination) is surfaced the same way, and a failed termination can settle before the child has exited.
  
  To serve both callers the engine gained an opt-in `output: "full"` mode (stdout piped, both streams returned complete); the default stays stdout ignored with a 4000-character stderr tail, so the claude capture sites behave as before. The engine is exported as the new `@kyoli-gam/provider-claude-code/capture-child` subpath. Captured output is now decoded by the stream, so a multi-byte character split across two chunks is no longer corrupted.
  
  Not covered: a parent killed with SIGKILL cannot run any cleanup, so its smoke child is not reaped in that case; the Windows path (`taskkill /T /F`) is not exercised by the automated tests; the `execFileSync` probes in `oauth-browser.ts` and the CLI entry point are separate and unchanged.

- [#91](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/91) [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - The typecheck plane now covers tests repo-wide (B-W7-152): every package's tsconfig include covers `tests/**/*` alongside `src/**/*`, so a type-invalid test file fails `turbo run typecheck` the same way src does — the B-W7-114 bug class (type-broken tests passing CI) is structurally closed.
  
  The gate surfaced 166 pre-existing test type errors; all fixed with minimal behavior-preserving type fixes. The recurring classes: optional-but-always-implemented manager interface methods (`markSuccessAtRevision?` et al.) called directly in tests now carry honest non-null assertions; stale `ReturnType<typeof vi.spyOn<console, "log">>` annotations became `MockInstance<typeof console.log>`; mock objects missing interface members (e.g. `markSuccess` on the codex executor mock) gained the missing `vi.fn()` members; StoredAccount/ManagedAccount fixtures gained their now-required fields; implicit-any callback params got real annotations; the anthropic package's tsconfig adds `allowJs` so tests importing `scripts/*.mjs` helpers typecheck against the implementations' inferred exports; the gateway tsconfig gains the `@kyoli-gam/provider-codex-chatgpt` source path mapping its tests already import through; two src type declarations were corrected without behavior change — the claude-code `CliVersionProbe` test-hook type narrowed to the single call shape the implementation actually invokes (`packages/providers/claude-code/src/cli-version.ts`, type alias only, runtime unchanged), and the cli usage-refresh error logger's provider param widened to the honest `provider: string` label the formatter actually prints (`packages/cli/src/usage-refresh-logging.ts`, declaration only — core's `ProviderId` events remain assignable; nothing changes at runtime).

- [#107](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/107) [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: key text is scrubbed from error text, log entries, request-audit rows and the named client-facing error paths, and a malformed key is refused as a set at load and on write.
  
  On Node 22 the host's own `Headers.set` / `fetch` error embeds the offending header value when it contains a newline, CR or NUL, and the old scrubber (`sanitizeError` in the anthropic plugin) stopped at the first whitespace, so the tail of a multi-line key reached thrown errors, logs, the gateway request log and persisted failure messages. (Checked with Node 22.23.2 and Bun 1.4.5: the Node errors include the value, the Bun errors do not.) One scrubber, `redact.ts` in `opencode-multi-account-core`, replaces it: error text goes through `errorMessage()`, the `client.app.log` entries through `redactValue()`, both request-log stores and the persisted `lastFailureMessage` scrub what they store, and `Authorization: Bearer` values are built by `bearerAuthorization()`. Registered access and refresh tokens, `Bearer <token>` values, `sk-ant-` tokens and signed JWTs are replaced; a string under 8 characters is not registered and a secret in another form is not recognised. Client-facing error text is scrubbed at several sites (the multi-account-core README, "Key material", lists them and says its list is not exhaustive); streamed upstream bodies and the codex-chatgpt chat-completions error objects (`createChatCompletionError`) are known not to be scrubbed. `sanitizeError` is deleted: it was a module-level function in the anthropic plugin's `shared/error-utils.ts` and was not exported from the package entry (which exports only the plugin and the default definition).
  
  A token with a control character, whitespace, a non-ASCII character or more than 16384 characters is now refused as a set. Loading the accounts file throws `CorruptStorageError` with the new reason `key-material` (its `cause` is a `KeyMaterialError`; the refused file is left in place and no backup copy is written). Reading the `@kyoli-gam/core` SQLite account table, creating or updating an account in either `@kyoli-gam/core` store, writing the accounts file, and `bearerAuthorization()` throw `KeyMaterialError` directly. New failure modes: a store that already holds such a token now fails to load (the accounts file, the SQLite table) until the token is fixed, and the create, update and write paths and `bearerAuthorization()` now throw for such a token. The `assertKeyShapes` refusals (the load and write checks) name the source, the zero-based index, the field and the reason class (at most 10 entries, then "and N more") with no key text; the `bearerAuthorization()` error names the source and the reason class (no index, no field list).
  
  The scrubber's registry follows the credential lifecycle: an accounts file and an account row declare the tokens they hold, a rotated-out or removed token is released, and a value held by two owners is reference counted. Registering is not refused for capacity. If the registry bound (4096 strings or 1 MiB) is reached, the credential that does not fit is pending (it is not matched by the scrubber on its own until capacity frees; a form it shares with a registered credential is matched), logging replaces the string and object fields outside a short allowlist with `[REDACTED]` (in request-log rows that includes `model`, `accountId`, `sessionKey` and `message`), and one `registry-saturated` event is emitted per episode. A live credential is not evicted to make room (the exception: the oldest in-flight entries beyond 8 per call-site label are dropped).
  
  The gateway's session-affinity fallback key changes from `fallback:<last 12 characters of the Authorization header>:<model>` to `fallback:<first 16 hex characters of the SHA-256 of the header>:<model>`, so the key holds a hash of the header and not the header text. Sticky sessions persisted under the old format are orphaned once (affinity re-forms on the next request; the old `sticky_sessions` rows stay until the purge, delete or clear admin endpoints remove them), and `request_logs` rows written before this change keep the old suffix until `POST /admin/request-logs/clear`. A gateway client key must be high-entropy, because the fingerprint is an unsalted, truncated hash.
  
  Public API: additive. `opencode-multi-account-core` exports the `redact` module (scrubber, registry, `KeyMaterialError`, the constants) and `accountKeyEntries`, and `@kyoli-gam/core` re-exports seven of those names. The `CorruptStorageReason` union gains `"key-material"`: that is an additive change to the type, but a consumer that switches exhaustively on it needs a new case. No package-entry export is removed. The exported `CorruptStorageError` constructor options gain an optional `detail` field (additive); no other exported signature changed (`sanitizeError`, above, was not an export).
  
  Not covered: values under 8 characters, unsigned JWTs and secrets in other shapes; the call-site scanner (`tests/callsite-routing.test.ts`) checks the call-site shapes it can see and lists the evasions it does not catch.
- Updated dependencies [[`afa7097`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/afa7097331088a764d7204b8bc8952f928ed2083), [`bcdd3de`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/bcdd3dea909210a45500b667f613818794f8477e), [`fac48d7`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/fac48d77233f137b64337dad9299512c841ffb08), [`8cd5902`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/8cd5902defcee7015877faf04927dec6e087850b), [`6b7b4c6`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/6b7b4c6e3e2eb9960141b683f3f6bc1b40bf9ff8), [`5516ab7`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/5516ab72292eb7850b994a12da1603414d76e22c), [`5b5c2fd`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/5b5c2fd6804e2b913403a59cfc9be02cc7094baf), [`9c13b42`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9c13b42e87f54153eae979bf73fce1d049bba5fc), [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65), [`db0360e`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/db0360eacb7774848b4642fd9d3df758f665d709), [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140)]:
  - @kyoli-gam/gateway@0.0.135
  - @kyoli-gam/core@0.0.134
  - @kyoli-gam/provider-claude-code@0.0.136
  - @kyoli-gam/provider-codex-chatgpt@0.0.134

## 0.0.139

### Patch Changes

- Updated dependencies [[`b42bec7`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/b42bec7866cb47f3cd73753852a7f6bdcad35b60)]:
  - @kyoli-gam/provider-claude-code@0.0.135
  - @kyoli-gam/core@0.0.133
  - @kyoli-gam/gateway@0.0.134
  - @kyoli-gam/provider-codex-chatgpt@0.0.133

## 0.0.138

### Patch Changes

- [#75](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/75) [`9a670b8`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9a670b846e8a5ec32d157579e904fcfee80ec680) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - unknown commands fail typed with non-zero exit, binary-probe read failures warn, browser-launch failures surface with the manual authorize URL, and the changeset changelog repo points at this repository (B-W7-140, B-W7-141, B-W7-147).
- Updated dependencies [[`1547a2d`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/1547a2d9476f0b073621fcfd37b13be0613d1c85), [`a29ebbb`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/a29ebbb5d26b2ca89d21833c0f7ff3e4c0bdad83)]:
  - @kyoli-gam/provider-claude-code@0.0.134
  - @kyoli-gam/core@0.0.132
  - @kyoli-gam/gateway@0.0.133
  - @kyoli-gam/provider-codex-chatgpt@0.0.132

## 0.0.137

### Patch Changes

- [`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Test plane: the type-invalid account-status fixture is corrected (B-W7-114) and the model-catalog 5xx-to-fallback path is pinned by test (B-W7-117 residual).
- Updated dependencies [[`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f)]:
  - @kyoli-gam/core@0.0.131
  - @kyoli-gam/gateway@0.0.132
  - @kyoli-gam/provider-claude-code@0.0.133
  - @kyoli-gam/provider-codex-chatgpt@0.0.131

## 0.0.136

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.130
  - @kyoli-gam/provider-claude-code@0.0.132
  - @kyoli-gam/gateway@0.0.131
  - @kyoli-gam/provider-codex-chatgpt@0.0.130

## 0.0.135

### Patch Changes

- [`846be77`](https://github.com/other-yuka/kyoli-gam/commit/846be77f4fd4622545c382febc27f88da15bf006) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - A signal-less non-ok upstream response with transport-class status (>= 500, outside 401/403/429) now records a transport-classified failure in the account ledger (B-W7-81); the response still propagates to the caller unchanged. Deliberately-benign compact verdicts (masked previous_response_not_found, budget exhaustion) now carry explicit neutral signals and the transport ledger respects them; real transport failures still record.
- Updated dependencies [[`846be77`](https://github.com/other-yuka/kyoli-gam/commit/846be77f4fd4622545c382febc27f88da15bf006)]:
  - @kyoli-gam/core@0.0.129
  - @kyoli-gam/gateway@0.0.130
  - @kyoli-gam/provider-codex-chatgpt@0.0.129
  - @kyoli-gam/provider-claude-code@0.0.131

## 0.0.134

### Patch Changes

- [`83432b3`](https://github.com/other-yuka/kyoli-gam/commit/83432b3ffcfd7442582ddfb10ec8fe1fe9a85194) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the remaining five silent-failure mediums surface typed and loud (B-W7-81 partial/82/83/105/106)
  
  A transport failure (a non-ok response carrying no failure signal) fell through every failure-ledger branch unrecorded - it now records a transport classification; an explicitly-set invalid KYOLI_PORT silently started the gateway on the default port - it now fails typed naming the value; the model-catalog's fallback swap on a zero-model upstream was silent - it now announces the fallback on the error channel; the dashboard rendered a malformed success (200 without the expected payloads) as an empty dashboard indistinguishable from no accounts - it now names the missing payloads in the error banner; the codex OAuth callback server threw unhandled rejections on malformed request URLs, hanging the browser - the callback now answers a typed 400.
- Updated dependencies [[`83432b3`](https://github.com/other-yuka/kyoli-gam/commit/83432b3ffcfd7442582ddfb10ec8fe1fe9a85194)]:
  - @kyoli-gam/core@0.0.128
  - @kyoli-gam/gateway@0.0.129
  - @kyoli-gam/provider-claude-code@0.0.130
  - @kyoli-gam/provider-codex-chatgpt@0.0.128

## 0.0.133

### Patch Changes

- [`3200871`](https://github.com/other-yuka/kyoli-gam/commit/32008713177769bccabde6211ef4bf562f7052b3) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the serve/reset/install/consume silent failures surface typed (B-W7-84/B-W7-85/B-W7-86/B-W7-87/B-W7-88/B-W7-89 closed)
  
  Six mediums reported success (or silence) over failure. Serve mode's usage-refresh `onError` was gated to `debug`, so at the default level a failed refresh was logged nowhere while the gateway ran (it now warns on the default channel naming the account, provider, and cause; `silent` still opts out) — the core package's own default wiring has emitted refresh failures on a real channel since B-W7-34, and the cli handler no longer downgrades that doctrine. `kyoli accounts reset-expired` dropped per-account reset failures from the count and exited 0 when the store applied none (the account was removed mid-run); failures are now named per account and the command exits 1. A reachable gateway that answered `opencode install`'s model probe with 200 but no usable models fell back to the static registry with no warning (unreachable and non-200 already warned); the reachable-but-empty arm now warns too. `kyoli codex-reset consume` that consumed nothing — no available credits, or the requested `--credit-id` not among them — printed the reason and exited 0 in both plain and `--json` modes; it now exits 1 (the same contract the confirmation-required arm already honored). A config file with a `logLevel` that is not `silent|info|debug`, `planWeights` entries that are not positive numbers, or a non-object `planWeights` silently defaulted those fields; those now fail typed through the landed `CliConfigError` contract, and the same class of malformed values in the environment (`KYOLI_LOG_LEVEL=bogus`, a malformed or partially-valid `KYOLI_PLAN_WEIGHTS`) fails typed through `CliEnvConfigError` naming the variable — an empty or unset environment value still means unset. The restore-side readdir sibling of this class (unreadable backup directory reported as "no backup found") already landed typed in B-W7-09/B-W7-10 and is enshrined by `import-restore-typed.test.ts`.

## 0.0.132

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.127
  - @kyoli-gam/provider-claude-code@0.0.129
  - @kyoli-gam/gateway@0.0.128
  - @kyoli-gam/provider-codex-chatgpt@0.0.127

## 0.0.131

### Patch Changes

- [`9581d0f`](https://github.com/other-yuka/kyoli-gam/commit/9581d0fc7922f4881f0102674f868c957adaf1b1) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the multi-account-core migration/bootstrap/pool-config/lock silent failures surface typed and loud (B-W7-70/B-W7-71/B-W7-72/B-W7-73 closed)
  
  Four silent paths in the shared multi-account core could eat real failures and hand the caller a lie. The auth.json migration read swallowed every fs error and every corrupt shape into "nothing to migrate" (B-W7-70) - an unreadable or corrupt auth.json now rejects with a typed AuthMigrationReadError naming the path, the reason class ("unreadable" / "corrupt", fragment-free parse position only), and remediation; only a MISSING auth.json (ENOENT) reads as "nothing to migrate", because reporting nothing-to-migrate while the file holds real credentials strands them at first use with no signal anywhere, and entry-level gaps (no matching provider key, non-oauth entry, empty refresh) keep the legitimate `false` contract. The native plugin's bootstrap sync read auth.json through the same swallow-everything catch (B-W7-71) - a corrupt or unreadable file read as "no auth" and the sync then OVERWROTE the file's provider entry with the stored account, a misread that destroys on-disk credentials; the read now rejects with a typed BootstrapAuthReadError BEFORE the overwrite decision (the corrupt bytes are never clobbered by the failed sync either), while a well-formed file that simply holds no entry for the provider keeps the legitimate overwrite path. The pool/chain config source resolution swallowed the project-config probe's errors (B-W7-72) - any non-ENOENT failure (EACCES, ENOTDIR, ...) silently switched the config source from the project file to the global file, running the plugin on a different pool/chain configuration with zero indication; only a MISSING project config (ENOENT) falls through to the global file now, every other probe failure rejects naming the project path and the fs error code ("the config source is NOT silently switched"). The cross-process claims lock's acquire loop swallowed stat/rm failures on the existing lock in one catch (B-W7-73) - a stale lock that could not be inspected or cleared spun the unbounded for(;;) forever and writeClaim hung with no indication and no cause anywhere; the stale-break now fails typed with the landed LockAcquisitionError (reused from file-lock, B-W7-63's idiom) carrying the true cause, while the benign races (the lock vanishing between EEXIST and stat, another owner releasing or re-locking mid-removal) still retry quietly - the unbounded wait itself remains the cross-process contract for a LIVE lock held elsewhere, and the hang-forever-on-unremovable-stale-lock class is closed.
  
  Changeset covers the multi-account-core area per the PR-48/PR-34 core-area precedent (the same changed package): the fixed versioning trio by the changeset `fixed` config (core + anthropic + codex travel with multi-account-core), plus the @kyoli-gam cascade (gateway depends on @kyoli-gam/core which depends on multi-account-core; cli depends on gateway and core), which is why it is the mechanically-complete x6 and not the PR-26 mixed x3.
- Updated dependencies [[`9581d0f`](https://github.com/other-yuka/kyoli-gam/commit/9581d0fc7922f4881f0102674f868c957adaf1b1)]:
  - @kyoli-gam/core@0.0.126
  - @kyoli-gam/gateway@0.0.127
  - @kyoli-gam/provider-claude-code@0.0.128
  - @kyoli-gam/provider-codex-chatgpt@0.0.126

## 0.0.130

### Patch Changes

- [`d516f72`](https://github.com/other-yuka/kyoli-gam/commit/d516f7267bf4dbdc342a4a3e5789075cc05518d0) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the gateway reset/store silent failures surface typed (B-W7-74/B-W7-75/B-W7-77/B-W7-78/B-W7-79 closed)
  
  Five gateway failure paths degraded silently. A malformed JSON body collapsed into "no body" (`readJsonBody` swallowing the parse error) and fell through to a misleading `provider_not_resolved` telling the caller to "provide a familiar provider model" when the body never parsed at all (B-W7-74) - a JSON `content-type` body that fails `json()` now fails typed as `invalid_json_body` 400 before routing, on both the provider flow and the admin `readJsonObject` flow, while GET/HEAD and non-JSON content types keep their legitimate no-body behavior. The 2-second Codex responses WebSocket peek raced its receive against a timeout, and when the timeout won the losing receiver stayed registered inside the websocket: the first message after the timeout was delivered to the abandoned promise and silently dropped, so the provider never saw it (B-W7-75) - the peek now returns the still-pending receive alongside the timed-out result and the routed socket wraps it in a `PendingGatewayWebSocket` whose first read consumes that same pending promise, so the first post-timeout message reaches the provider in order instead of dying in the losing receiver (an in-window message still routes through the preload unchanged). The bulk reset-expired loop omitted accounts whose `resetState` returned no record, making a partial reset failure look like a clean success listing (B-W7-77) - failed resets now fail the request typed as `account_reset_failed` 500 naming every failed account id, while a fully successful bulk reset still returns the reset records. The Codex reset-credit consume path papered over a failed local `resetState` with the stale pre-reset account record and answered `consumed: true` as if the local state had reset (B-W7-78) - a failed local reset now fails typed as `account_reset_failed` 500 stating the credit was consumed upstream while the stored record still reflects the pre-reset state, and a successful reset still flows into the usage refresh. The unconfigured-store admin routes answered success-shaped empties: sticky-session list returned a 200 empty list, delete answered a 404 for a session no store ever held, clear/purge answered "cleared 0", and request-log listing answered a 200 empty list (B-W7-79) - without the store each route now fails typed as `admin_store_not_configured` 503 naming the missing gateway option (`stickySessions` / `requestLogs`) and the remediation, matching the landed `admin_token_not_configured` doctrine, while configured stores answer with real data unchanged (`/admin/request-logs/clear` keeps its existing shape and is out of this row's scope).
  
  Changeset covers the gateway area per the PR-41 precedent: `@kyoli-gam/gateway` source changes cascade to `@kyoli-gam/cli` (workspace dependency), plus the fixed versioning trio.
- Updated dependencies [[`d516f72`](https://github.com/other-yuka/kyoli-gam/commit/d516f7267bf4dbdc342a4a3e5789075cc05518d0)]:
  - @kyoli-gam/gateway@0.0.126
  - @kyoli-gam/core@0.0.125
  - @kyoli-gam/provider-claude-code@0.0.127
  - @kyoli-gam/provider-codex-chatgpt@0.0.125

## 0.0.129

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.124
  - @kyoli-gam/provider-claude-code@0.0.126
  - @kyoli-gam/gateway@0.0.125
  - @kyoli-gam/provider-codex-chatgpt@0.0.124

## 0.0.128

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.123
  - @kyoli-gam/provider-claude-code@0.0.125
  - @kyoli-gam/gateway@0.0.124
  - @kyoli-gam/provider-codex-chatgpt@0.0.123

## 0.0.127

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.122
  - @kyoli-gam/provider-claude-code@0.0.124
  - @kyoli-gam/gateway@0.0.123
  - @kyoli-gam/provider-codex-chatgpt@0.0.122

## 0.0.126

### Patch Changes

- [`d691b43`](https://github.com/other-yuka/kyoli-gam/commit/d691b4314554694b3c109de7f79e521f8fdfae92) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the multi-account-core storage/claims/locks silent failures surface typed and loud (B-W7-59/B-W7-60/B-W7-61/B-W7-62/B-W7-63/B-W7-64/B-W7-65/B-W7-68 closed)
  
  Eight silent paths in the shared multi-account core could eat real failures and hand the caller a lie. The cross-process claims read swallowed every fs error and every corrupt shape into "no claims" (B-W7-59) - an EACCES or corrupt claims file now rejects with a typed ClaimsReadError naming path, reason class ("unreadable" / "parse"), and remediation; only a MISSING file reads as no-claims, because reading "no claims" while another process holds a live claim is the double-booking class. markAuthFailure ignored mutateStorageIfCredentialsMatch's boolean (B-W7-60) - a concurrent credential rewrite legitimately wins the race and the drop stays (applying a stale failure marker to re-authed credentials would be wrong), but it is no longer silent: the drop logs loud with the uuid and the verification instruction. The corrupt-storage pre-failure backup swallowed its own write failure (B-W7-61) - the backup summary is now carried on the CorruptStorageError (backupFailure field + message note: the original bytes remain in place, copy them manually before any repair) instead of losing the only recovery evidence invisibly. The directory lock's lease renewal swallowed utimes failures (B-W7-62) - a stolen or removed lease now fails the held work with a typed LockLeaseLostError (the critical section is no longer protected; the holder must not proceed unguarded; the work itself is not aborted - the holder learns typed and decides). removeIfStale swallowed its own failures (B-W7-63) - a stale lock that cannot be inspected or cleared (EACCES, ...) fails fast with a typed LockAcquisitionError carrying the true cause instead of burning every retry into the generic "Failed to acquire lock"; benign races (ENOENT / ENOTEMPTY / EEXIST - lock vanished or another owner re-locked mid-removal) still retry quietly. The executor's revocation check swallowed body-read failures into "not revoked" (B-W7-64) - a failed check now fails the attempt loud (console.error + toast) and routes through markAuthFailure, never success bookkeeping; a first-pass 403 that is not recognized as a revocation now logs loud before its success bookkeeping (the bookkeeping contract itself is pinned by the dependent executor suites and stays until the owning lane flips it - disclosed). A uuid-less (corrupt) account row silently burned retry iterations (B-W7-65) - the skip now logs and toasts loud and the exhausted-retries message names the corrupt-row skips alongside network errors. addAccount's three no-op paths were silent (B-W7-68) - credentials without a refresh token throw a typed AddAccountError; a duplicate refresh token (cache or store level) resolves a typed AddAccountResult ({added: false, reason}) and logs loud; the store's addAccount returns whether it inserted; callers (the auth handlers still count-comparing) keep compiling and behaving, and can now read the outcome instead of probing.
  
  Changeset covers the multi-account-core area per the PR-34 precedent (the same changed package): the fixed versioning trio by the changeset `fixed` config (core + anthropic + codex travel with multi-account-core), plus the @kyoli-gam cascade (gateway depends on @kyoli-gam/core which depends on multi-account-core; cli depends on gateway and core), which is why it is the mechanically-complete x6 and not the PR-26 mixed x3.
- Updated dependencies [[`d691b43`](https://github.com/other-yuka/kyoli-gam/commit/d691b4314554694b3c109de7f79e521f8fdfae92)]:
  - @kyoli-gam/core@0.0.121
  - @kyoli-gam/gateway@0.0.122
  - @kyoli-gam/provider-claude-code@0.0.123
  - @kyoli-gam/provider-codex-chatgpt@0.0.121

## 0.0.125

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.120
  - @kyoli-gam/provider-claude-code@0.0.122
  - @kyoli-gam/gateway@0.0.121
  - @kyoli-gam/provider-codex-chatgpt@0.0.120

## 0.0.124

### Patch Changes

- [`c0a73e7`](https://github.com/other-yuka/kyoli-gam/commit/c0a73e71c8601d21ca8043d2cec863e3f209e474) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: Codex Claude bridge unparseable upstream responses and unconvertible images fail typed, never fabricated or silently dropped (B-W7-20/B-W7-80 closed)
  
  An unparseable upstream 200 response (broken JSON, or JSON that is not an object) fell into `json().catch(() => undefined)` and `convertAnthropicMessageToResponsePayload` returned a bare response shell, which every response mode packaged as a completed empty result: the streaming path emitted `response.completed` with empty output, the non-streaming path returned the empty shell as a 200, and the compact path coerced the shell to `status: "completed"` - the fabrication class verified live in the PR-32 era. The unparseable case now returns a failed payload carrying the typed `upstream_error` ("Claude bridge received an unparseable upstream response."), so all three modes surface `response.failed` / `status: "failed"` and the caller decides fallback. Non-data-URL images (https URLs, missing `image_url`, non-base64 data URLs) were silently dropped from converted messages by `convertImageSource` returning `undefined`; per the bridge's image contract (matching the codex-chatgpt provider's base64-data-URL-only validation), unconvertible images now fail the conversion with a typed `invalid_request` 400 before the provider is called, and valid base64 data URLs still convert to Claude image blocks (guarded).
  
  Changeset covers the gateway area per the PR-41 precedent: `@kyoli-gam/gateway` source changes cascade to `@kyoli-gam/cli` (workspace dependency), plus the fixed versioning trio.
- Updated dependencies [[`c0a73e7`](https://github.com/other-yuka/kyoli-gam/commit/c0a73e71c8601d21ca8043d2cec863e3f209e474)]:
  - @kyoli-gam/gateway@0.0.120
  - @kyoli-gam/core@0.0.119
  - @kyoli-gam/provider-claude-code@0.0.121
  - @kyoli-gam/provider-codex-chatgpt@0.0.119

## 0.0.123

### Patch Changes

- [`a366669`](https://github.com/other-yuka/kyoli-gam/commit/a366669eb791d79d46940fdf1c3fcd45f1202f63) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: dashboard session releases surface failures typed, never as invisible rejections (B-W7-48 closed)
  
  The dashboard's session-release actions were invoked through `void`-discarded promises with no catch in the action callbacks, so a failed sticky-session delete or purge died as an unhandled rejection while the UI implied success. A failed release or purge now surfaces its error message in the dashboard's error banner (a 401 still routes to the admin token prompt instead), matching the account-action error handling.
- Updated dependencies [[`a366669`](https://github.com/other-yuka/kyoli-gam/commit/a366669eb791d79d46940fdf1c3fcd45f1202f63)]:
  - @kyoli-gam/gateway@0.0.119
  - @kyoli-gam/core@0.0.118
  - @kyoli-gam/provider-claude-code@0.0.120
  - @kyoli-gam/provider-codex-chatgpt@0.0.118

## 0.0.122

### Patch Changes

- [`df13a0c`](https://github.com/other-yuka/kyoli-gam/commit/df13a0c32c9de87f16baabc6c38dbd56a7e063c3) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the raw-parse-message doctrine lands repo-wide - error surfaces name path, cause-class, remediation; raw parse-message fragments of file content never reach a surface
  
  JSON.parse failures were still handing V8's raw error message to error surfaces at five file-content sites and one credential-bearing response site. V8 parse errors quote a window of the input verbatim, so any `${error.message}` carries file content into logs/stderr - whatever that file later holds (file content drifts toward secrets; the surface cannot know tomorrow's schema). The plugin config (load and one-field update), the pool/chain config, the OpenCode account-import source, and the OAuth override file now fail with the fragment-free form: path + cause-class ("not valid JSON") + the sanitized parse position + the remediation. `opencode install` no longer lets a raw SyntaxError escape from a malformed opencode.json or auth.json - the auth file is credential-bearing, and the escaped parser message quoted a window of its content - those now fail typed with the same fragment-free form. The Anthropic token endpoint's invalid-JSON error no longer echoes the response body (`body=`/`details=`) - a malformed token response can carry credential material - and names url + cause-class + position + remediation instead. The parse-position extraction everywhere is now tail-anchored to V8's message-final "at position N (line L column C)" so payload digits the parser echoes verbatim (a file reading "position 4242" near the corruption) can never masquerade as a parser position; the helper lives in the new dependency-free `parse-error.ts` in multi-account-core and is byte-consistently mirrored in cli and anthropic-multi-account (no dependency between the packages). fs errno strings (ENOENT/EACCES) keep their interpolations - they name no file content. Deliberate provider-message FIELD extraction (e.g. the 429 enricher) is unchanged.
- Updated dependencies [[`df13a0c`](https://github.com/other-yuka/kyoli-gam/commit/df13a0c32c9de87f16baabc6c38dbd56a7e063c3)]:
  - @kyoli-gam/core@0.0.117
  - @kyoli-gam/gateway@0.0.118
  - @kyoli-gam/provider-claude-code@0.0.119
  - @kyoli-gam/provider-codex-chatgpt@0.0.117

## 0.0.121

### Patch Changes

- [`fb7f66a`](https://github.com/other-yuka/kyoli-gam/commit/fb7f66a5e1f507d0605816aad51dccbac2362cf8) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the cli reports failure loud - doctor exit codes, update results, unreadable bodies, config errors (B-W7-37/B-W7-38/B-W7-39/B-W7-40 closed)
  
  Four spots printed or defaulted over failure. `kyoli accounts enable|disable|pause` printed "Enabled/Disabled/Paused account" from the pre-update name even when the store reported the update never applied (the account was removed or its credentials changed mid-update); the state update now fails typed naming the account, the requested state, and the retry path. `kyoli doctor pool` could never exit non-zero - every check was warn-level - so an unreachable pool (no accounts) and a degraded pool (no ready accounts) passed the doctor silently; those two structural checks now fail and the doctor exits 1. `kyoli doctor codex --sdk` without the `openai` npm package recorded a warning and exited 0; the missing SDK is now a failing check with a non-zero exit. The claude billing-claim doctor recorded "pass" in the silent-downgrade check when the response body was unreadable (an unreadable body means the downgrade check cannot run, and the enshrining exit-0 test now asserts the loud contract). A config file that was malformed, not a JSON object, or unreadable silently defaulted the whole cli run; those now fail typed (CliConfigError names the path and the remediation `kyoli config init --force`) while an absent config file stays the documented defaults posture. The malformed-JSON failure reports the parse position only (the accounts storage reader's landed sanitization convention) - raw parser messages embed a window of the file's content around the failure, a credential fragment when the corruption sits inside `adminToken` - so the file's contents are never quoted back in the error.

## 0.0.120

### Patch Changes

- [`37e2c50`](https://github.com/other-yuka/kyoli-gam/commit/37e2c508ba2f9b02f55b047c2d7cec5e29c462b8) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: corrupt account rows and failed schema migrations fail typed and loud, never silent (B-W7-35/B-W7-36 closed)
  
  A SQLite account row whose credentials_json or metadata_json column did not hold a JSON object was silently coerced to an empty record: the account loaded with garbage-or-empty credentials and only failed much later as an unexplained 401. Row parsing now throws a typed CorruptAccountRowError naming the account id, provider, kind, and the offending column, with a redacted parse-error summary (position only) as the cause - the raw parser message can embed payload fragments and is never surfaced; well-formed but non-object values (arrays, scalars, null) fail the same way instead of coercing. Separately, the schema migration wrapped every ALTER TABLE in a bare catch whose only justification was the duplicate-column steady state, so a locked database or an IO error was swallowed and the migration silently never happened; column absence is now detected by inspection (pragma table_info, the pattern request-logs.ts already uses) and ALTER TABLE failures propagate loud.
- Updated dependencies [[`37e2c50`](https://github.com/other-yuka/kyoli-gam/commit/37e2c508ba2f9b02f55b047c2d7cec5e29c462b8)]:
  - @kyoli-gam/core@0.0.116
  - @kyoli-gam/gateway@0.0.117
  - @kyoli-gam/provider-claude-code@0.0.118
  - @kyoli-gam/provider-codex-chatgpt@0.0.116

## 0.0.119

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.115
  - @kyoli-gam/provider-claude-code@0.0.117
  - @kyoli-gam/gateway@0.0.116
  - @kyoli-gam/provider-codex-chatgpt@0.0.115

## 0.0.118

### Patch Changes

- [`d11e7ac`](https://github.com/other-yuka/kyoli-gam/commit/d11e7ac666ead8ae9be243fd696c54ba5445b8fd) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the scheduled usage refresh observes its result and emits failures loud (B-W7-33/B-W7-34 closed)
  
  A scheduled refresh cycle discarded its outcome: a crash escaped as an unhandled rejection and the cycle died with nothing emitted anywhere. The cycle now observes its result - failures surface on the error channel naming the failed and checked counts and the stale-snapshot consequence, a crash surfaces with its cause, and the schedule re-arms either way. The refresh error handler was optional and the default configuration wired nothing, so a failed refresh emitted nothing while the account's usage data silently aged; the default handler now emits the account, provider, status, and cause on the error channel, and callers wiring their own handler are unchanged.
- Updated dependencies [[`d11e7ac`](https://github.com/other-yuka/kyoli-gam/commit/d11e7ac666ead8ae9be243fd696c54ba5445b8fd)]:
  - @kyoli-gam/core@0.0.114
  - @kyoli-gam/gateway@0.0.115
  - @kyoli-gam/provider-claude-code@0.0.116
  - @kyoli-gam/provider-codex-chatgpt@0.0.114

## 0.0.117

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.113
  - @kyoli-gam/provider-claude-code@0.0.115
  - @kyoli-gam/gateway@0.0.114
  - @kyoli-gam/provider-codex-chatgpt@0.0.113

## 0.0.116

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.112
  - @kyoli-gam/provider-claude-code@0.0.114
  - @kyoli-gam/gateway@0.0.113
  - @kyoli-gam/provider-codex-chatgpt@0.0.112

## 0.0.115

### Patch Changes

- [`c9d7c39`](https://github.com/other-yuka/kyoli-gam/commit/c9d7c3971e0a3da4030930a2779b4f2e153f0ba9) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: background refresh, executor network errors, and the OAuth browser spawn surface loud (B-W7-28/B-W7-29/B-W7-30 closed)
  
  A proactive-refresh crash was visible only with debug:true - tokens silently expired toward expiry with no visible cause; the crash and the failed auth-failure persist now land on the error channel naming the consequence. The executor's network-error path continued on the next account with only a quiet_mode-suppressed TUI toast, and the exhausted-retries message blamed "auth errors, rate limits, or token issues" even when every observed failure was a network error; network errors now always surface on the error channel and the exhausted message names the observed network causes. The Codex OAuth browser spawn discarded the exec error callback, so a missing/broken browser binary sat silently under a five-minute callback wait; the failure now logs immediately with the command, the cause, and the URL to open by hand.
- Updated dependencies [[`c9d7c39`](https://github.com/other-yuka/kyoli-gam/commit/c9d7c3971e0a3da4030930a2779b4f2e153f0ba9)]:
  - @kyoli-gam/core@0.0.111
  - @kyoli-gam/gateway@0.0.112
  - @kyoli-gam/provider-claude-code@0.0.113
  - @kyoli-gam/provider-codex-chatgpt@0.0.111

## 0.0.114

### Patch Changes

- [`f7354a4`](https://github.com/other-yuka/kyoli-gam/commit/f7354a4b95bbfb0d5fb38e4311f0b186484a7618) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: config load/update and pool/chain config failures fail typed, never silently degrade (B-W7-21/B-W7-22/B-W7-23 closed)
  
  An unreadable, malformed, or schema-invalid plugin config silently became the defaults - quietly turning off claims, quotas, and refresh; it now fails typed naming the path and the cause (a missing file stays a legitimate fresh-install default). A one-field config update over a corrupt or unreadable file silently rewrote the whole file with only that field, destroying the rest; the update now refuses typed and leaves the file untouched. Pool/chain config parse or validation errors silently loaded as "no pools, no chains" - cascade failover off with zero indication; they now fail typed (a missing file stays legitimately empty).

- [`f181f13`](https://github.com/other-yuka/kyoli-gam/commit/f181f132db5afc98379df95bf290bc361d86531e) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the claim and persistence background writes surface failures loud, never silently (B-W7-24/B-W7-25/B-W7-26/B-W7-27 closed)
  
  A failed cross-process claim write was swallowed inside writeClaim itself, so the write resolved as-if-held and two processes could take the same account; it now rejects typed. The manager's fire-and-forget persistence writes - the claim write, the active-account persistence, the OpenCode auth sync, and the OpenCode auth clear - discarded every rejection with catch(() => {}), so stale or expired credentials silently persisted and memory diverged from disk on failure; every rejection now surfaces loud on the error channel naming the operation and the cause (the writes stay fire-and-forget by design - selection never blocks on persistence - but a failure is never silently ignored).
- Updated dependencies [[`f7354a4`](https://github.com/other-yuka/kyoli-gam/commit/f7354a4b95bbfb0d5fb38e4311f0b186484a7618), [`f181f13`](https://github.com/other-yuka/kyoli-gam/commit/f181f132db5afc98379df95bf290bc361d86531e)]:
  - @kyoli-gam/core@0.0.110
  - @kyoli-gam/gateway@0.0.111
  - @kyoli-gam/provider-claude-code@0.0.112
  - @kyoli-gam/provider-codex-chatgpt@0.0.110

## 0.0.113

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.109
  - @kyoli-gam/provider-claude-code@0.0.111
  - @kyoli-gam/gateway@0.0.110
  - @kyoli-gam/provider-codex-chatgpt@0.0.109

## 0.0.112

### Patch Changes

- [`508be3b`](https://github.com/other-yuka/kyoli-gam/commit/508be3b4cceb686e0b0e046c2490ae3cab7a2b8e) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: gateway websocket errors and failed sends surface typed, never silently degrade (B-W7-18/B-W7-19 closed)
  
  A socket error was repackaged as a clean close with no code, reason, or log; it now surfaces as a typed error message carrying the cause, and the Claude bridge answers it with a typed failure frame plus a 1011 close. A send over a non-OPEN socket silently discarded the data, leaving clients hanging on chunks that never arrived; sends over a dead socket now fail typed. The codex relay tears down its upstream on a client transport error instead of treating it as data.
- Updated dependencies [[`508be3b`](https://github.com/other-yuka/kyoli-gam/commit/508be3b4cceb686e0b0e046c2490ae3cab7a2b8e)]:
  - @kyoli-gam/core@0.0.108
  - @kyoli-gam/gateway@0.0.109
  - @kyoli-gam/provider-claude-code@0.0.110
  - @kyoli-gam/provider-codex-chatgpt@0.0.108

## 0.0.111

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.107
  - @kyoli-gam/provider-claude-code@0.0.109
  - @kyoli-gam/gateway@0.0.108
  - @kyoli-gam/provider-codex-chatgpt@0.0.107

## 0.0.110

### Patch Changes

- [`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the admin API fails closed and an outbound transform failure never leaks the original body (B-W7-11/B-W7-12 closed)
  
  The gateway's admin authorization failed open: an unset KYOLI_ADMIN_TOKEN silently disabled ALL /admin/* authorization and served the admin API to anyone. The admin API is now disabled without a configured token - /admin/* requests are answered with a typed 503 admin_token_not_configured naming the remediation - and a configured token behaves exactly as before (401 over a wrong token, 200 over the correct bearer or x-kyoli-admin-token header). The CLI's missing-token warning now says the routes are disabled, not unprotected.
  
  The anthropic runtime's outbound body transform swallowed every failure and sent the original UNTRANSFORMED body upstream - no masking, no client identity, and a response reverse lookup that could never match. A transform failure now fails the request typed (a 500 internal_error whose message names the transform failure); the original body never reaches the upstream, and well-formed requests transform exactly as before.
- Updated dependencies [[`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807)]:
  - @kyoli-gam/gateway@0.0.107
  - @kyoli-gam/core@0.0.106
  - @kyoli-gam/provider-claude-code@0.0.108
  - @kyoli-gam/provider-codex-chatgpt@0.0.106

## 0.0.109

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.105
  - @kyoli-gam/provider-claude-code@0.0.107
  - @kyoli-gam/gateway@0.0.106
  - @kyoli-gam/provider-codex-chatgpt@0.0.105

## 0.0.108

### Patch Changes

- [`b19174d`](https://github.com/other-yuka/kyoli-gam/commit/b19174d21901e6af2e6990653fb4126e9e591499) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the CLI refuses to report success over failures (B-W7-09/B-W7-10 closed)
  
  The opencode import swallowed a malformed or unreadable account source into zero accounts and printed "0 created" with exit 0; the source is now read typed - an absent file stays a legitimate zero, a present-but-malformed or unreadable source fails the import naming the path and the cause. The restore's backup-scan feeder swallowed an unreadable directory into "No backup found" with exit 0; the scan is now typed - a genuinely absent directory stays restored:false (and the CLI now exits 1 over it, with the printers saying FAILED), an unreadable directory fails typed, and an explicit --backup that does not exist fails typed with the remediation.

## 0.0.107

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.104
  - @kyoli-gam/provider-claude-code@0.0.106
  - @kyoli-gam/gateway@0.0.105
  - @kyoli-gam/provider-codex-chatgpt@0.0.104

## 0.0.106

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.103
  - @kyoli-gam/provider-claude-code@0.0.105
  - @kyoli-gam/gateway@0.0.104
  - @kyoli-gam/provider-codex-chatgpt@0.0.103

## 0.0.105

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.102
  - @kyoli-gam/provider-claude-code@0.0.104
  - @kyoli-gam/gateway@0.0.103
  - @kyoli-gam/provider-codex-chatgpt@0.0.102

## 0.0.104

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.101
  - @kyoli-gam/provider-claude-code@0.0.103
  - @kyoli-gam/gateway@0.0.102
  - @kyoli-gam/provider-codex-chatgpt@0.0.101

## 0.0.103

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.100
  - @kyoli-gam/provider-claude-code@0.0.102
  - @kyoli-gam/gateway@0.0.101
  - @kyoli-gam/provider-codex-chatgpt@0.0.100

## 0.0.102

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.99
  - @kyoli-gam/provider-claude-code@0.0.101
  - @kyoli-gam/gateway@0.0.100
  - @kyoli-gam/provider-codex-chatgpt@0.0.99

## 0.0.101

### Patch Changes

- Updated dependencies [[`64b0697`](https://github.com/other-yuka/kyoli-gam/commit/64b0697cf6ab67c4e16ca7588ad5d6d2f1ce0f17)]:
  - @kyoli-gam/provider-codex-chatgpt@0.0.98
  - @kyoli-gam/gateway@0.0.99
  - @kyoli-gam/core@0.0.98
  - @kyoli-gam/provider-claude-code@0.0.100

## 0.0.100

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.97
  - @kyoli-gam/provider-claude-code@0.0.99
  - @kyoli-gam/gateway@0.0.98
  - @kyoli-gam/provider-codex-chatgpt@0.0.97

## 0.0.99

### Patch Changes

- [#453](https://github.com/other-yuka/kyoli-gam/pull/453) [`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086) Thanks [@other-yuka](https://github.com/other-yuka)! - Use active quota windows, provider utilization claims, and distinct Retry-After cooldowns for Claude rate limits. Prevent stale success and usage results from restoring cleared limits across shared and gateway account paths.
- Updated dependencies [[`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086), [`47d1f33`](https://github.com/other-yuka/kyoli-gam/commit/47d1f333f26deac765f440cf35ed4c870312e2c7)]:
  - @kyoli-gam/core@0.0.96
  - @kyoli-gam/provider-claude-code@0.0.98
  - @kyoli-gam/provider-codex-chatgpt@0.0.96
  - @kyoli-gam/gateway@0.0.97

## 0.0.98

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.95
  - @kyoli-gam/provider-claude-code@0.0.97
  - @kyoli-gam/gateway@0.0.96
  - @kyoli-gam/provider-codex-chatgpt@0.0.95

## 0.0.97

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.94
  - @kyoli-gam/provider-claude-code@0.0.96
  - @kyoli-gam/gateway@0.0.95
  - @kyoli-gam/provider-codex-chatgpt@0.0.94

## 0.0.96

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.93
  - @kyoli-gam/provider-claude-code@0.0.95
  - @kyoli-gam/gateway@0.0.94
  - @kyoli-gam/provider-codex-chatgpt@0.0.93

## 0.0.95

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.92
  - @kyoli-gam/provider-claude-code@0.0.94
  - @kyoli-gam/gateway@0.0.93
  - @kyoli-gam/provider-codex-chatgpt@0.0.92

## 0.0.94

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.91
  - @kyoli-gam/provider-claude-code@0.0.93
  - @kyoli-gam/gateway@0.0.92
  - @kyoli-gam/provider-codex-chatgpt@0.0.91

## 0.0.93

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.90
  - @kyoli-gam/provider-claude-code@0.0.92
  - @kyoli-gam/gateway@0.0.91
  - @kyoli-gam/provider-codex-chatgpt@0.0.90

## 0.0.92

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.89
  - @kyoli-gam/provider-claude-code@0.0.91
  - @kyoli-gam/gateway@0.0.90
  - @kyoli-gam/provider-codex-chatgpt@0.0.89

## 0.0.91

### Patch Changes

- [#428](https://github.com/other-yuka/kyoli-gam/pull/428) [`243e633`](https://github.com/other-yuka/kyoli-gam/commit/243e63336ca96f8297abc188135b6d1da548ee16) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve terminal bridge failures and protect OAuth and usage refreshes from
  overwriting concurrent account credentials.
- Updated dependencies [[`243e633`](https://github.com/other-yuka/kyoli-gam/commit/243e63336ca96f8297abc188135b6d1da548ee16)]:
  - @kyoli-gam/core@0.0.88
  - @kyoli-gam/gateway@0.0.89
  - @kyoli-gam/provider-claude-code@0.0.90
  - @kyoli-gam/provider-codex-chatgpt@0.0.88

## 0.0.90

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.87
  - @kyoli-gam/provider-claude-code@0.0.89
  - @kyoli-gam/gateway@0.0.88
  - @kyoli-gam/provider-codex-chatgpt@0.0.87

## 0.0.89

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.86
  - @kyoli-gam/provider-claude-code@0.0.88
  - @kyoli-gam/gateway@0.0.87
  - @kyoli-gam/provider-codex-chatgpt@0.0.86

## 0.0.88

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.85
  - @kyoli-gam/provider-claude-code@0.0.87
  - @kyoli-gam/gateway@0.0.86
  - @kyoli-gam/provider-codex-chatgpt@0.0.85

## 0.0.87

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.84
  - @kyoli-gam/provider-claude-code@0.0.86
  - @kyoli-gam/gateway@0.0.85
  - @kyoli-gam/provider-codex-chatgpt@0.0.84

## 0.0.86

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.83
  - @kyoli-gam/provider-claude-code@0.0.85
  - @kyoli-gam/gateway@0.0.84
  - @kyoli-gam/provider-codex-chatgpt@0.0.83

## 0.0.85

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.82
  - @kyoli-gam/provider-claude-code@0.0.84
  - @kyoli-gam/gateway@0.0.83
  - @kyoli-gam/provider-codex-chatgpt@0.0.82

## 0.0.84

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.81
  - @kyoli-gam/provider-claude-code@0.0.83
  - @kyoli-gam/gateway@0.0.82
  - @kyoli-gam/provider-codex-chatgpt@0.0.81

## 0.0.83

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.80
  - @kyoli-gam/provider-claude-code@0.0.82
  - @kyoli-gam/gateway@0.0.81
  - @kyoli-gam/provider-codex-chatgpt@0.0.80

## 0.0.82

### Patch Changes

- Updated dependencies [[`a77312b`](https://github.com/other-yuka/kyoli-gam/commit/a77312b5555dde5d078d27b106d507e5d4ef3692)]:
  - @kyoli-gam/gateway@0.0.80
  - @kyoli-gam/core@0.0.79
  - @kyoli-gam/provider-codex-chatgpt@0.0.79
  - @kyoli-gam/provider-claude-code@0.0.81

## 0.0.81

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.78
  - @kyoli-gam/provider-claude-code@0.0.80
  - @kyoli-gam/gateway@0.0.79
  - @kyoli-gam/provider-codex-chatgpt@0.0.78

## 0.0.80

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.77
  - @kyoli-gam/provider-claude-code@0.0.79
  - @kyoli-gam/gateway@0.0.78
  - @kyoli-gam/provider-codex-chatgpt@0.0.77

## 0.0.79

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.76
  - @kyoli-gam/provider-claude-code@0.0.78
  - @kyoli-gam/gateway@0.0.77
  - @kyoli-gam/provider-codex-chatgpt@0.0.76

## 0.0.78

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.75
  - @kyoli-gam/provider-claude-code@0.0.77
  - @kyoli-gam/gateway@0.0.76
  - @kyoli-gam/provider-codex-chatgpt@0.0.75

## 0.0.77

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.74
  - @kyoli-gam/provider-claude-code@0.0.76
  - @kyoli-gam/gateway@0.0.75
  - @kyoli-gam/provider-codex-chatgpt@0.0.74

## 0.0.76

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.73
  - @kyoli-gam/provider-claude-code@0.0.75
  - @kyoli-gam/gateway@0.0.74
  - @kyoli-gam/provider-codex-chatgpt@0.0.73

## 0.0.75

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.72
  - @kyoli-gam/provider-claude-code@0.0.74
  - @kyoli-gam/gateway@0.0.73
  - @kyoli-gam/provider-codex-chatgpt@0.0.72

## 0.0.74

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.71
  - @kyoli-gam/provider-claude-code@0.0.73
  - @kyoli-gam/gateway@0.0.72
  - @kyoli-gam/provider-codex-chatgpt@0.0.71

## 0.0.73

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.70
  - @kyoli-gam/provider-claude-code@0.0.72
  - @kyoli-gam/gateway@0.0.71
  - @kyoli-gam/provider-codex-chatgpt@0.0.70

## 0.0.72

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.69
  - @kyoli-gam/provider-claude-code@0.0.71
  - @kyoli-gam/gateway@0.0.70
  - @kyoli-gam/provider-codex-chatgpt@0.0.69

## 0.0.71

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.68
  - @kyoli-gam/provider-claude-code@0.0.70
  - @kyoli-gam/gateway@0.0.69
  - @kyoli-gam/provider-codex-chatgpt@0.0.68

## 0.0.70

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.67
  - @kyoli-gam/provider-claude-code@0.0.69
  - @kyoli-gam/gateway@0.0.68
  - @kyoli-gam/provider-codex-chatgpt@0.0.67

## 0.0.69

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.66
  - @kyoli-gam/provider-claude-code@0.0.68
  - @kyoli-gam/gateway@0.0.67
  - @kyoli-gam/provider-codex-chatgpt@0.0.66

## 0.0.68

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.65
  - @kyoli-gam/provider-claude-code@0.0.67
  - @kyoli-gam/gateway@0.0.66
  - @kyoli-gam/provider-codex-chatgpt@0.0.65

## 0.0.67

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.64
  - @kyoli-gam/provider-claude-code@0.0.66
  - @kyoli-gam/gateway@0.0.65
  - @kyoli-gam/provider-codex-chatgpt@0.0.64

## 0.0.66

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.63
  - @kyoli-gam/provider-claude-code@0.0.65
  - @kyoli-gam/gateway@0.0.64
  - @kyoli-gam/provider-codex-chatgpt@0.0.63

## 0.0.65

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.62
  - @kyoli-gam/provider-claude-code@0.0.64
  - @kyoli-gam/gateway@0.0.63
  - @kyoli-gam/provider-codex-chatgpt@0.0.62

## 0.0.64

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.61
  - @kyoli-gam/provider-claude-code@0.0.63
  - @kyoli-gam/gateway@0.0.62
  - @kyoli-gam/provider-codex-chatgpt@0.0.61

## 0.0.63

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.60
  - @kyoli-gam/provider-claude-code@0.0.62
  - @kyoli-gam/gateway@0.0.61
  - @kyoli-gam/provider-codex-chatgpt@0.0.60

## 0.0.62

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.59
  - @kyoli-gam/provider-claude-code@0.0.61
  - @kyoli-gam/gateway@0.0.60
  - @kyoli-gam/provider-codex-chatgpt@0.0.59

## 0.0.61

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.58
  - @kyoli-gam/provider-claude-code@0.0.60
  - @kyoli-gam/gateway@0.0.59
  - @kyoli-gam/provider-codex-chatgpt@0.0.58

## 0.0.60

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.57
  - @kyoli-gam/provider-claude-code@0.0.59
  - @kyoli-gam/gateway@0.0.58
  - @kyoli-gam/provider-codex-chatgpt@0.0.57

## 0.0.59

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.56
  - @kyoli-gam/provider-claude-code@0.0.58
  - @kyoli-gam/gateway@0.0.57
  - @kyoli-gam/provider-codex-chatgpt@0.0.56

## 0.0.58

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.55
  - @kyoli-gam/provider-claude-code@0.0.57
  - @kyoli-gam/gateway@0.0.56
  - @kyoli-gam/provider-codex-chatgpt@0.0.55

## 0.0.57

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.54
  - @kyoli-gam/provider-claude-code@0.0.56
  - @kyoli-gam/gateway@0.0.55
  - @kyoli-gam/provider-codex-chatgpt@0.0.54

## 0.0.56

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.53
  - @kyoli-gam/provider-claude-code@0.0.55
  - @kyoli-gam/gateway@0.0.54
  - @kyoli-gam/provider-codex-chatgpt@0.0.53

## 0.0.55

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.52
  - @kyoli-gam/provider-claude-code@0.0.54
  - @kyoli-gam/gateway@0.0.53
  - @kyoli-gam/provider-codex-chatgpt@0.0.52

## 0.0.54

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.51
  - @kyoli-gam/provider-claude-code@0.0.53
  - @kyoli-gam/gateway@0.0.52
  - @kyoli-gam/provider-codex-chatgpt@0.0.51

## 0.0.53

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.50
  - @kyoli-gam/provider-claude-code@0.0.52
  - @kyoli-gam/gateway@0.0.51
  - @kyoli-gam/provider-codex-chatgpt@0.0.50

## 0.0.52

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.49
  - @kyoli-gam/provider-claude-code@0.0.51
  - @kyoli-gam/gateway@0.0.50
  - @kyoli-gam/provider-codex-chatgpt@0.0.49

## 0.0.51

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.48
  - @kyoli-gam/provider-claude-code@0.0.50
  - @kyoli-gam/gateway@0.0.49
  - @kyoli-gam/provider-codex-chatgpt@0.0.48

## 0.0.50

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.47
  - @kyoli-gam/provider-claude-code@0.0.49
  - @kyoli-gam/gateway@0.0.48
  - @kyoli-gam/provider-codex-chatgpt@0.0.47

## 0.0.49

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.46
  - @kyoli-gam/provider-claude-code@0.0.48
  - @kyoli-gam/gateway@0.0.47
  - @kyoli-gam/provider-codex-chatgpt@0.0.46

## 0.0.48

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.45
  - @kyoli-gam/provider-claude-code@0.0.47
  - @kyoli-gam/gateway@0.0.46
  - @kyoli-gam/provider-codex-chatgpt@0.0.45

## 0.0.47

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.44
  - @kyoli-gam/provider-claude-code@0.0.46
  - @kyoli-gam/gateway@0.0.45
  - @kyoli-gam/provider-codex-chatgpt@0.0.44

## 0.0.46

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.43
  - @kyoli-gam/provider-claude-code@0.0.45
  - @kyoli-gam/gateway@0.0.44
  - @kyoli-gam/provider-codex-chatgpt@0.0.43

## 0.0.45

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.42
  - @kyoli-gam/provider-claude-code@0.0.44
  - @kyoli-gam/gateway@0.0.43
  - @kyoli-gam/provider-codex-chatgpt@0.0.42

## 0.0.44

### Patch Changes

- [#276](https://github.com/other-yuka/kyoli-gam/pull/276) [`f478046`](https://github.com/other-yuka/kyoli-gam/commit/f478046b3b8d2ff2e3fb3de4203c937a37264016) Thanks [@other-yuka](https://github.com/other-yuka)! - Keep Claude obedience doctor prompt-order checks aligned with the selected model prompt.

## 0.0.43

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.41
  - @kyoli-gam/provider-claude-code@0.0.43
  - @kyoli-gam/gateway@0.0.42
  - @kyoli-gam/provider-codex-chatgpt@0.0.41

## 0.0.42

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.40
  - @kyoli-gam/provider-claude-code@0.0.42
  - @kyoli-gam/gateway@0.0.41
  - @kyoli-gam/provider-codex-chatgpt@0.0.40

## 0.0.41

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.39
  - @kyoli-gam/provider-claude-code@0.0.41
  - @kyoli-gam/gateway@0.0.40
  - @kyoli-gam/provider-codex-chatgpt@0.0.39

## 0.0.40

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.38
  - @kyoli-gam/provider-claude-code@0.0.40
  - @kyoli-gam/gateway@0.0.39
  - @kyoli-gam/provider-codex-chatgpt@0.0.38

## 0.0.39

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.37
  - @kyoli-gam/provider-claude-code@0.0.39
  - @kyoli-gam/gateway@0.0.38
  - @kyoli-gam/provider-codex-chatgpt@0.0.37

## 0.0.38

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.36
  - @kyoli-gam/provider-claude-code@0.0.38
  - @kyoli-gam/gateway@0.0.37
  - @kyoli-gam/provider-codex-chatgpt@0.0.36

## 0.0.37

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.35
  - @kyoli-gam/provider-claude-code@0.0.37
  - @kyoli-gam/gateway@0.0.36
  - @kyoli-gam/provider-codex-chatgpt@0.0.35

## 0.0.36

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.34
  - @kyoli-gam/provider-claude-code@0.0.36
  - @kyoli-gam/gateway@0.0.35
  - @kyoli-gam/provider-codex-chatgpt@0.0.34

## 0.0.35

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.33
  - @kyoli-gam/provider-claude-code@0.0.35
  - @kyoli-gam/gateway@0.0.34
  - @kyoli-gam/provider-codex-chatgpt@0.0.33

## 0.0.34

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.32
  - @kyoli-gam/provider-claude-code@0.0.34
  - @kyoli-gam/gateway@0.0.33
  - @kyoli-gam/provider-codex-chatgpt@0.0.32

## 0.0.33

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.31
  - @kyoli-gam/provider-claude-code@0.0.33
  - @kyoli-gam/gateway@0.0.32
  - @kyoli-gam/provider-codex-chatgpt@0.0.31

## 0.0.32

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.30
  - @kyoli-gam/provider-claude-code@0.0.32
  - @kyoli-gam/gateway@0.0.31
  - @kyoli-gam/provider-codex-chatgpt@0.0.30

## 0.0.31

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.29
  - @kyoli-gam/provider-claude-code@0.0.31
  - @kyoli-gam/gateway@0.0.30
  - @kyoli-gam/provider-codex-chatgpt@0.0.29

## 0.0.30

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.28
  - @kyoli-gam/provider-claude-code@0.0.30
  - @kyoli-gam/gateway@0.0.29
  - @kyoli-gam/provider-codex-chatgpt@0.0.28

## 0.0.29

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.27
  - @kyoli-gam/provider-claude-code@0.0.29
  - @kyoli-gam/gateway@0.0.28
  - @kyoli-gam/provider-codex-chatgpt@0.0.27

## 0.0.28

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.26
  - @kyoli-gam/provider-claude-code@0.0.28
  - @kyoli-gam/gateway@0.0.27
  - @kyoli-gam/provider-codex-chatgpt@0.0.26

## 0.0.27

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.25
  - @kyoli-gam/provider-claude-code@0.0.27
  - @kyoli-gam/gateway@0.0.26
  - @kyoli-gam/provider-codex-chatgpt@0.0.25

## 0.0.26

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.24
  - @kyoli-gam/provider-claude-code@0.0.26
  - @kyoli-gam/gateway@0.0.25
  - @kyoli-gam/provider-codex-chatgpt@0.0.24

## 0.0.25

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.23
  - @kyoli-gam/provider-claude-code@0.0.25
  - @kyoli-gam/gateway@0.0.24
  - @kyoli-gam/provider-codex-chatgpt@0.0.23

## 0.0.24

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.22
  - @kyoli-gam/provider-claude-code@0.0.24
  - @kyoli-gam/gateway@0.0.23
  - @kyoli-gam/provider-codex-chatgpt@0.0.22

## 0.0.23

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.21
  - @kyoli-gam/provider-claude-code@0.0.23
  - @kyoli-gam/gateway@0.0.22
  - @kyoli-gam/provider-codex-chatgpt@0.0.21

## 0.0.22

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.20
  - @kyoli-gam/provider-claude-code@0.0.22
  - @kyoli-gam/gateway@0.0.21
  - @kyoli-gam/provider-codex-chatgpt@0.0.20

## 0.0.21

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.19
  - @kyoli-gam/provider-claude-code@0.0.21
  - @kyoli-gam/gateway@0.0.20
  - @kyoli-gam/provider-codex-chatgpt@0.0.19

## 0.0.20

### Patch Changes

- Updated dependencies [[`670f55b`](https://github.com/other-yuka/kyoli-gam/commit/670f55b0d5b34d3fa54141758580ab76cd906326)]:
  - @kyoli-gam/provider-claude-code@0.0.20
  - @kyoli-gam/core@0.0.18
  - @kyoli-gam/gateway@0.0.19
  - @kyoli-gam/model-registry@0.0.19
  - @kyoli-gam/provider-codex-chatgpt@0.0.18

## 0.0.19

### Patch Changes

- Updated dependencies [[`5d3c7cf`](https://github.com/other-yuka/kyoli-gam/commit/5d3c7cf0cf10b54ed5e426f5c605cd95809941d3)]:
  - @kyoli-gam/provider-claude-code@0.0.19
  - @kyoli-gam/core@0.0.17
  - @kyoli-gam/gateway@0.0.18
  - @kyoli-gam/model-registry@0.0.18
  - @kyoli-gam/provider-codex-chatgpt@0.0.17

## 0.0.18

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.16
  - @kyoli-gam/gateway@0.0.17
  - @kyoli-gam/model-registry@0.0.17
  - @kyoli-gam/provider-claude-code@0.0.18
  - @kyoli-gam/provider-codex-chatgpt@0.0.16

## 0.0.17

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.15
  - @kyoli-gam/gateway@0.0.16
  - @kyoli-gam/model-registry@0.0.16
  - @kyoli-gam/provider-claude-code@0.0.17
  - @kyoli-gam/provider-codex-chatgpt@0.0.15

## 0.0.16

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.14
  - @kyoli-gam/gateway@0.0.15
  - @kyoli-gam/model-registry@0.0.15
  - @kyoli-gam/provider-claude-code@0.0.16
  - @kyoli-gam/provider-codex-chatgpt@0.0.14

## 0.0.15

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.13
  - @kyoli-gam/gateway@0.0.14
  - @kyoli-gam/model-registry@0.0.14
  - @kyoli-gam/provider-claude-code@0.0.15
  - @kyoli-gam/provider-codex-chatgpt@0.0.13

## 0.0.14

### Patch Changes

- [#149](https://github.com/other-yuka/kyoli-gam/pull/149) [`7c2afdf`](https://github.com/other-yuka/kyoli-gam/commit/7c2afdfaf4f356e66d55e5cd9db254373b16a1ae) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Sonnet 5 metadata across the model registry, Claude Code provider, gateway bridge catalog, adaptive-thinking request handling, and CLI defaults.

- Updated dependencies [[`7c2afdf`](https://github.com/other-yuka/kyoli-gam/commit/7c2afdfaf4f356e66d55e5cd9db254373b16a1ae)]:
  - @kyoli-gam/model-registry@0.0.13
  - @kyoli-gam/provider-claude-code@0.0.14
  - @kyoli-gam/gateway@0.0.13
  - @kyoli-gam/core@0.0.12
  - @kyoli-gam/provider-codex-chatgpt@0.0.12

## 0.0.13

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.11
  - @kyoli-gam/gateway@0.0.12
  - @kyoli-gam/model-registry@0.0.12
  - @kyoli-gam/provider-claude-code@0.0.13
  - @kyoli-gam/provider-codex-chatgpt@0.0.11

## 0.0.12

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.10
  - @kyoli-gam/gateway@0.0.11
  - @kyoli-gam/model-registry@0.0.11
  - @kyoli-gam/provider-claude-code@0.0.12
  - @kyoli-gam/provider-codex-chatgpt@0.0.10

## 0.0.11

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.9
  - @kyoli-gam/gateway@0.0.10
  - @kyoli-gam/model-registry@0.0.10
  - @kyoli-gam/provider-claude-code@0.0.11
  - @kyoli-gam/provider-codex-chatgpt@0.0.9

## 0.0.10

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.8
  - @kyoli-gam/gateway@0.0.9
  - @kyoli-gam/model-registry@0.0.9
  - @kyoli-gam/provider-claude-code@0.0.10
  - @kyoli-gam/provider-codex-chatgpt@0.0.8

## 0.0.9

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.7
  - @kyoli-gam/gateway@0.0.8
  - @kyoli-gam/model-registry@0.0.8
  - @kyoli-gam/provider-claude-code@0.0.9
  - @kyoli-gam/provider-codex-chatgpt@0.0.7

## 0.0.8

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.6
  - @kyoli-gam/gateway@0.0.7
  - @kyoli-gam/model-registry@0.0.7
  - @kyoli-gam/provider-claude-code@0.0.8
  - @kyoli-gam/provider-codex-chatgpt@0.0.6

## 0.0.7

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.5
  - @kyoli-gam/gateway@0.0.6
  - @kyoli-gam/model-registry@0.0.6
  - @kyoli-gam/provider-claude-code@0.0.7
  - @kyoli-gam/provider-codex-chatgpt@0.0.5

## 0.0.6

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.4
  - @kyoli-gam/gateway@0.0.5
  - @kyoli-gam/model-registry@0.0.5
  - @kyoli-gam/provider-claude-code@0.0.6
  - @kyoli-gam/provider-codex-chatgpt@0.0.4

## 0.0.5

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.3
  - @kyoli-gam/gateway@0.0.4
  - @kyoli-gam/model-registry@0.0.4
  - @kyoli-gam/provider-claude-code@0.0.5
  - @kyoli-gam/provider-codex-chatgpt@0.0.3

## 0.0.4

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.2
  - @kyoli-gam/gateway@0.0.3
  - @kyoli-gam/model-registry@0.0.3
  - @kyoli-gam/provider-claude-code@0.0.4
  - @kyoli-gam/provider-codex-chatgpt@0.0.2

## 0.0.3

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.1
  - @kyoli-gam/gateway@0.0.2
  - @kyoli-gam/model-registry@0.0.2
  - @kyoli-gam/provider-claude-code@0.0.3
  - @kyoli-gam/provider-codex-chatgpt@0.0.1

## 0.0.2

### Patch Changes

- Updated dependencies [[`6e86270`](https://github.com/other-yuka/kyoli-gam/commit/6e86270b294610f445e88ed99662f5e0a5da6daa)]:
  - @kyoli-gam/provider-claude-code@0.0.2

## 0.0.1

### Patch Changes

- [#85](https://github.com/other-yuka/kyoli-gam/pull/85) [`6a705ba`](https://github.com/other-yuka/kyoli-gam/commit/6a705ba0b1771868fbfec93479c621cf62fa2212) Thanks [@other-yuka](https://github.com/other-yuka)! - Add Claude Code drift safety gates, client-system precedence framing, an obedience doctor check, and suspended Fable handling.

- Updated dependencies [[`6a705ba`](https://github.com/other-yuka/kyoli-gam/commit/6a705ba0b1771868fbfec93479c621cf62fa2212)]:
  - @kyoli-gam/provider-claude-code@0.0.1
  - @kyoli-gam/model-registry@0.0.1
  - @kyoli-gam/gateway@0.0.1
