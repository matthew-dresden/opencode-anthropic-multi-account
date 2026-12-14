# opencode-anthropic-multi-account

## 0.3.68

### Patch Changes

- [#111](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/111) [`4ad60c0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/4ad60c0fe0f4a288099106a67913a9a884718b9c) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - The v241 host refresh runs through the pool store's shared refresh primitive instead of a hand-rolled store read/write (Azure DevOps [#2940](https://github.com/matthew-dresden/opencode-anthropic-multi-account/issues/2940)).
  
  `createRefresh` previously looked the account up by refresh token and applied the refresh patch with a per-write `mutateAccount` - no lock spanning the token-endpoint call and the write-back - so two concurrent refreshes could double-consume the same server-side refresh token and a pool that rotated its own copy while a refresh was on the wire got clobbered by the loser's patch. The refresh now runs through `AccountStore.refreshAccountCredentials` - the same primitive the runtime's proactive refresh queue uses - which is directory-locked across the refresh and the write-back and credential-snapshot-matched: a pool that rotated mid-flight yields the pool's newer credential to the host instead of the stale call's patch, and a pool entry that disappears (before the store's refresh lock admits the call, or while the refresh is in flight) still fails typed with its remediation and without consuming a server-side token in the pre-lock case.
  
  `loadManagerFromDisk` in the auth-ux handler now uses the shared `createEmptyPoolAuth` builder instead of a hand-rolled empty-auth literal - one empty-auth shape for the plugin's pool-auth seed, carrying the plugin `methodID`.
  
  `CODE_MODE_REDIRECT_URI` carries a documented note: it is a constant because the fork's detected OAuth config exposes no redirect field (`clientId`, `authorizeUrl`, `scopes` only), and the token exchange must receive the identical value.

- [#86](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/86) [`a20fffa`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/a20fffa6d0a9de0d155a2b49b0b81b6cfacc06c2) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - the oauth-config cache, the bundled||shared||defaults source chains, and the claude version probes fail loud: a corrupt cache read warns naming the path and cause, a failed preserved-entries read skips the save instead of clobbering the cache down to a single entry, write failures warn while staying best-effort (B-W7-118); a fallback chain that lands on its hardcoded last resort names the field and the configured sources that did not supply it (B-W7-119); probe failures name the candidate and cause, and the all-probes-failed demotion to candidates[0] announces itself while keeping the pick (B-W7-126).

- [#89](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/89) [`113d3e0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/113d3e04fcce0913a6a32e6031509df9d7cc3b8e) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: parse failures and log-delivery failures surface typed, with stderr as the last-resort channel (B-W7-120, B-W7-124).
  
  Two silent-failure mediums in the anthropic plugin. `extractFirstUserText` collapsed any parse failure into an empty first-user message with zero trace; the failure now surfaces as a typed warn naming only the error NAME and the input byte-length — never `error.message`, which V8 embeds with fragments of the payload (user prompts) — and the empty fallback stays the non-fatal contract (pinned). The migrated log deliveries — the token refresh path's refresh-failure log, `debugLog`, `showToast`'s delivery-failure record, and the six plugin-init logs — no longer end `.catch(() => {})`, so a log can no longer silently vanish when the app-log sink itself rejects; the shared `deliverLogWithStderrFallback` helper now re-emits the same line to `process.stderr` — a channel that cannot be the failing sink — keeping each line's level, mirroring the landed codex `logRefreshFailure` fix. Other log deliveries in the package stay under their own audit rows.

- [#85](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/85) [`c168f93`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/c168f93e983865d2fe033cd844483650119de4b4) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: OAuth browser-launch failures surface typed with the manual authorize URL, and the dead post-exchange usage call is removed (B-W7-122, B-W7-123).
  
  `openBrowser` swallowed launch failures in an empty exec callback and a silent catch - the login flow announced "waiting for browser authorization" while a failed `open`/`xdg-open` left the user stranded without the URL; failures now surface on the error channel naming the command, the failure detail, and the authorize URL to open manually (mirrors the cli B-W7-141 fix; the best-effort nature stays - the flow continues with manual URL entry). The post-exchange `fetchUsage` call in `loginWithOAuth` was dead code: its result was discarded from birth, the usage cache is populated exclusively by the quota-check flow, and `fetchUsage` never rejects, so the surrounding catch was unreachable - removed with its now-pointless test seam.

- [#87](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/87) [`ed18b02`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/ed18b02f95efba6fec67297b781fefea48c5ae66) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - observation losses, model-unknown attributions, and probe-evidence read failures surface typed (B-W7-125, B-W7-127, B-W7-128).

- [#102](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/102) [`3b5a848`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/3b5a84832c08468073000bf547fb480f80ac5e0a) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: the claude fingerprint-capture child is always terminated (B-W7-151).
  
  The throwaway `claude --print -p hi` child spawned by the live fingerprint refresh and the template-drift check used to be killed only on timeout, and only the direct child: a descendant it left behind survived every outcome, and a capture still in flight when the host process exited (or was interrupted) left the `claude` running forever, starving later work on a busy machine. The two capture sites now share one helper that runs the child in its own process group (POSIX), and the capture call settles only after the child has exited. How the group is ended depends on the path: on a timeout it gets SIGTERM, then SIGKILL after a bounded grace (stragglers are SIGKILLed as soon as the child itself exits); after a clean or non-zero exit any descendants left in the group are SIGKILLed immediately; after a spawn error the group is SIGKILLed immediately; and when the host process exits or receives SIGINT, SIGTERM or SIGHUP mid-capture, every live capture group is SIGKILLed immediately with no grace (the signal is then re-raised unless another listener handles it). The grace is configurable with `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (non-negative integer milliseconds, at most 2147483647, default 2000); a malformed value fails the capture typed. Windows force-kills the process tree with `taskkill /T /F` (not exercised by the automated tests). A parent killed with SIGKILL cannot be intercepted, so its capture child is not reaped in that case.
  
  The anthropic package's unit tests no longer spawn a real `claude`: plugin initialisation fires a fire-and-forget live fingerprint refresh, which on a machine with `claude` installed started (and abandoned) a real capture in every plugin-loading test. A package-wide vitest setup file now makes that refresh a no-op, and a guard test fails if the wiring is lost.

- [#104](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/104) [`9c13b42`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9c13b42e87f54153eae979bf73fce1d049bba5fc) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: the opencode and codex smoke children started by the `kyoli` CLI are always reaped with their whole process group (B-W7-151 follow-up).
  
  `kyoli doctor opencode --run` and `kyoli doctor codex --e2e` (`--opencode`, `--codex-cli`, `--codex-cli-tools`) each had a private copy of an `execFileWithTimeout` that, on a timeout, sent SIGTERM (then SIGKILL after one second) to the direct child only and rejected without waiting for it to exit. A descendant the child left behind, or one that ignored SIGTERM, survived forever, and after a clean or non-zero exit any descendant survived as well. The two copies are replaced by one shared `execFileWithTimeout` (`packages/cli/src/exec-file.ts`) built on the claude capture engine from the earlier B-W7-151 fix: the child runs in its own process group (POSIX), the call settles only after the child has exited, and the group is ended on every path (timeout: SIGTERM then SIGKILL after the bounded grace, with stragglers SIGKILLed as soon as the child exits; clean or non-zero exit: leftovers SIGKILLed immediately; parent exit or SIGINT, SIGTERM or SIGHUP: every live group SIGKILLed immediately). `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (default 2000) now also bounds the SIGTERM-to-SIGKILL grace for these smoke children; before, the grace was a fixed one second. The messages and output handling callers rely on are unchanged for the paths that existed before: `Command timed out after <N>ms: ...`, `Command failed with code N|signal X: ...`, the spawn-error message, the complete untruncated stdout and stderr on timeout and non-zero-exit rejections, and the `Database migration complete` retry.
  
  One new failure mode: a set-but-malformed `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (anything other than a non-negative integer of at most 2147483647 milliseconds, including an empty string) now makes the smoke checks fail before any child is spawned, with an `ExecFileError` whose message names the variable and whose `cause` is the engine's typed error (empty stdout and stderr). Any other engine failure (a spawn failure, a failed termination) is surfaced the same way, and a failed termination can settle before the child has exited.
  
  To serve both callers the engine gained an opt-in `output: "full"` mode (stdout piped, both streams returned complete); the default stays stdout ignored with a 4000-character stderr tail, so the claude capture sites behave as before. The engine is exported as the new `@kyoli-gam/provider-claude-code/capture-child` subpath. Captured output is now decoded by the stream, so a multi-byte character split across two chunks is no longer corrupted.
  
  Not covered: a parent killed with SIGKILL cannot run any cleanup, so its smoke child is not reaped in that case; the Windows path (`taskkill /T /F`) is not exercised by the automated tests; the `execFileSync` probes in `oauth-browser.ts` and the CLI entry point are separate and unchanged.

- [#91](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/91) [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - The typecheck plane now covers tests repo-wide (B-W7-152): every package's tsconfig include covers `tests/**/*` alongside `src/**/*`, so a type-invalid test file fails `turbo run typecheck` the same way src does — the B-W7-114 bug class (type-broken tests passing CI) is structurally closed.
  
  The gate surfaced 166 pre-existing test type errors; all fixed with minimal behavior-preserving type fixes. The recurring classes: optional-but-always-implemented manager interface methods (`markSuccessAtRevision?` et al.) called directly in tests now carry honest non-null assertions; stale `ReturnType<typeof vi.spyOn<console, "log">>` annotations became `MockInstance<typeof console.log>`; mock objects missing interface members (e.g. `markSuccess` on the codex executor mock) gained the missing `vi.fn()` members; StoredAccount/ManagedAccount fixtures gained their now-required fields; implicit-any callback params got real annotations; the anthropic package's tsconfig adds `allowJs` so tests importing `scripts/*.mjs` helpers typecheck against the implementations' inferred exports; the gateway tsconfig gains the `@kyoli-gam/provider-codex-chatgpt` source path mapping its tests already import through; two src type declarations were corrected without behavior change — the claude-code `CliVersionProbe` test-hook type narrowed to the single call shape the implementation actually invokes (`packages/providers/claude-code/src/cli-version.ts`, type alias only, runtime unchanged), and the cli usage-refresh error logger's provider param widened to the honest `provider: string` label the formatter actually prints (`packages/cli/src/usage-refresh-logging.ts`, declaration only — core's `ProviderId` events remain assignable; nothing changes at runtime).

- [#94](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/94) [`68842f0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/68842f01f746fa03dd48297e1df8da496e9985d2) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: the anthropic plugin loads again under opencode 2.4.x and offers its OAuth login method.
  
  opencode 2.4.5 validates a plugin module's `default` export (an `id` plus a `setup` or `effect` function) and ignores hooks returned from `setup`. The anthropic plugin's bundle exported only the named `ClaudeMultiAuthPlugin`, so the loader rejected it with `Plugin must export a default definition ... Missing key at ["default"]` and the Anthropic login picker fell back to API-key only. This restores the 2.4.x registration plane (`src/v241/`: the integration OAuth method, the `model.request` / `http.response` request seam, the auth.json pool seed, and the API-key coexistence warning) over the current runtime modules, exports its definition as the module default, and pins the loader contract with permanent tests against the source module and the built bundle. The named export is unchanged.
  
  The restored plane fails typed instead of failing soft: a token exchange without a `refresh_token`, a pasted code that is not `code#state` with the expected state, and a refresh for a credential the account pool does not hold all throw typed errors with a remediation; every non-added `addAccount` outcome (duplicate refresh token, credentials replaced, store duplicate) is logged; host-shape drift in the integration listing fails typed and is logged at error level; and its log lines reach the host client sink (stderr when the host exposes none, or when the sink rejects). The request seam only injects the pool's Bearer token for the anthropic provider on the https Anthropic API origin (scheme, host and port).

- [#107](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/107) [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: key text is scrubbed from error text, log entries, request-audit rows and the named client-facing error paths, and a malformed key is refused as a set at load and on write.
  
  On Node 22 the host's own `Headers.set` / `fetch` error embeds the offending header value when it contains a newline, CR or NUL, and the old scrubber (`sanitizeError` in the anthropic plugin) stopped at the first whitespace, so the tail of a multi-line key reached thrown errors, logs, the gateway request log and persisted failure messages. (Checked with Node 22.23.2 and Bun 1.4.5: the Node errors include the value, the Bun errors do not.) One scrubber, `redact.ts` in `opencode-multi-account-core`, replaces it: error text goes through `errorMessage()`, the `client.app.log` entries through `redactValue()`, both request-log stores and the persisted `lastFailureMessage` scrub what they store, and `Authorization: Bearer` values are built by `bearerAuthorization()`. Registered access and refresh tokens, `Bearer <token>` values, `sk-ant-` tokens and signed JWTs are replaced; a string under 8 characters is not registered and a secret in another form is not recognised. Client-facing error text is scrubbed at several sites (the multi-account-core README, "Key material", lists them and says its list is not exhaustive); streamed upstream bodies and the codex-chatgpt chat-completions error objects (`createChatCompletionError`) are known not to be scrubbed. `sanitizeError` is deleted: it was a module-level function in the anthropic plugin's `shared/error-utils.ts` and was not exported from the package entry (which exports only the plugin and the default definition).
  
  A token with a control character, whitespace, a non-ASCII character or more than 16384 characters is now refused as a set. Loading the accounts file throws `CorruptStorageError` with the new reason `key-material` (its `cause` is a `KeyMaterialError`; the refused file is left in place and no backup copy is written). Reading the `@kyoli-gam/core` SQLite account table, creating or updating an account in either `@kyoli-gam/core` store, writing the accounts file, and `bearerAuthorization()` throw `KeyMaterialError` directly. New failure modes: a store that already holds such a token now fails to load (the accounts file, the SQLite table) until the token is fixed, and the create, update and write paths and `bearerAuthorization()` now throw for such a token. The `assertKeyShapes` refusals (the load and write checks) name the source, the zero-based index, the field and the reason class (at most 10 entries, then "and N more") with no key text; the `bearerAuthorization()` error names the source and the reason class (no index, no field list).
  
  The scrubber's registry follows the credential lifecycle: an accounts file and an account row declare the tokens they hold, a rotated-out or removed token is released, and a value held by two owners is reference counted. Registering is not refused for capacity. If the registry bound (4096 strings or 1 MiB) is reached, the credential that does not fit is pending (it is not matched by the scrubber on its own until capacity frees; a form it shares with a registered credential is matched), logging replaces the string and object fields outside a short allowlist with `[REDACTED]` (in request-log rows that includes `model`, `accountId`, `sessionKey` and `message`), and one `registry-saturated` event is emitted per episode. A live credential is not evicted to make room (the exception: the oldest in-flight entries beyond 8 per call-site label are dropped).
  
  The gateway's session-affinity fallback key changes from `fallback:<last 12 characters of the Authorization header>:<model>` to `fallback:<first 16 hex characters of the SHA-256 of the header>:<model>`, so the key holds a hash of the header and not the header text. Sticky sessions persisted under the old format are orphaned once (affinity re-forms on the next request; the old `sticky_sessions` rows stay until the purge, delete or clear admin endpoints remove them), and `request_logs` rows written before this change keep the old suffix until `POST /admin/request-logs/clear`. A gateway client key must be high-entropy, because the fingerprint is an unsalted, truncated hash.
  
  Public API: additive. `opencode-multi-account-core` exports the `redact` module (scrubber, registry, `KeyMaterialError`, the constants) and `accountKeyEntries`, and `@kyoli-gam/core` re-exports seven of those names. The `CorruptStorageReason` union gains `"key-material"`: that is an additive change to the type, but a consumer that switches exhaustively on it needs a new case. No package-entry export is removed. The exported `CorruptStorageError` constructor options gain an optional `detail` field (additive); no other exported signature changed (`sanitizeError`, above, was not an export).
  
  Not covered: values under 8 characters, unsigned JWTs and secrets in other shapes; the call-site scanner (`tests/callsite-routing.test.ts`) checks the call-site shapes it can see and lists the evasions it does not catch.
- Updated dependencies [[`9d748f7`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9d748f771715e94e11e50a78a21abfceaab22c68), [`1553812`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/15538123f68f5178e9f675faaff92202d2bc80d8), [`a20fffa`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/a20fffa6d0a9de0d155a2b49b0b81b6cfacc06c2), [`113d3e0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/113d3e04fcce0913a6a32e6031509df9d7cc3b8e), [`c168f93`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/c168f93e983865d2fe033cd844483650119de4b4), [`ed18b02`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/ed18b02f95efba6fec67297b781fefea48c5ae66), [`3b5a848`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/3b5a84832c08468073000bf547fb480f80ac5e0a), [`9c13b42`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9c13b42e87f54153eae979bf73fce1d049bba5fc), [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65), [`68842f0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/68842f01f746fa03dd48297e1df8da496e9985d2), [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140)]:
  - opencode-multi-account-core@0.3.68

## 0.3.67

### Patch Changes

- [#78](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/78) [`fc15f0a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/fc15f0a3e05acc02b6f6b0f1c91e7f09657e39f7) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: toast delivery failures, sticky-key parse fallbacks, and confirm cancels surface typed instead of vanishing or masquerading as "No" (B-W7-142, B-W7-143, B-W7-144).
  
  Three silent-failure mediums. `showToast` swallowed TUI delivery failures in a bare empty catch (duplicated in all three packages), so a toast that never reached the TUI left no trace; the failure is now named on the client's app log channel — the `quiet_mode` opt-out gate is unchanged (pinned contract). The executor's `extractFirstUserTextFromBody` returned `undefined` on a sticky-key parse failure, silently degrading to the session-id header fallback; the parse failure is now announced on the loud channel before the fallback applies — the fallback priority is unchanged (pinned contract). `confirm` resolved `null` select results (escape, SIGINT) as an explicit "No", so a cancellation masqueraded as a decision; it now throws a typed `ConfirmCancelledError`, and all four consumer sites (the delete-all and delete-account confirms in the anthropic and codex auth menus) abort to their cancel actions instead of recording a "No".
- Updated dependencies [[`fc15f0a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/fc15f0a3e05acc02b6f6b0f1c91e7f09657e39f7)]:
  - opencode-multi-account-core@0.3.67

## 0.3.66

### Patch Changes

- [#74](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/74) [`57176d2`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/57176d2678b024e286a86c79681d81804a09af36) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: the dead OAuth-flow error handler is removed and token-refresh failure logs gain a non-vanishing fallback surface (B-W7-145, B-W7-146).
  
  Two silent-failure mediums. In `addMoreAccountsLoop`, a try/catch wrapped only the plain property read `methodResult.flow` — a read that cannot throw on the non-null reference guaranteed by the `if (!methodResult) break;` guard above it — so the "Failed to start OAuth flow" handler was dead code that let a reader trust a safety net that does not exist; it is deleted (the live handler around the real throwing await, `flow.callback()`, is untouched). In `refreshToken`, both refresh-failure log calls ended `.catch(() => {})`, so the log of a token refresh failure could itself silently vanish when the app-log sink rejected; the shared `logRefreshFailure` helper now re-emits the same line to `process.stderr` — a channel that cannot be the failing sink — when the primary `client.app.log` delivery rejects.
- Updated dependencies [[`57176d2`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/57176d2678b024e286a86c79681d81804a09af36)]:
  - opencode-multi-account-core@0.3.66

## 0.3.65

### Patch Changes

- [`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Test plane: the type-invalid account-status fixture is corrected (B-W7-114) and the model-catalog 5xx-to-fallback path is pinned by test (B-W7-117 residual).
- Updated dependencies [[`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f)]:
  - opencode-multi-account-core@0.3.65

## 0.3.64

### Patch Changes

- [`9851ff1`](https://github.com/other-yuka/kyoli-gam/commit/9851ff1cf435221ed077682e36a6e35b2eea0196) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - the two always-pass test stubs (harness smoke + win32 guard) became honest verifiable assertions / skips (B-W7-107, B-W7-113)
- Updated dependencies [[`9851ff1`](https://github.com/other-yuka/kyoli-gam/commit/9851ff1cf435221ed077682e36a6e35b2eea0196)]:
  - opencode-multi-account-core@0.3.64

## 0.3.63

### Patch Changes

- [`846be77`](https://github.com/other-yuka/kyoli-gam/commit/846be77f4fd4622545c382febc27f88da15bf006) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - A signal-less non-ok upstream response with transport-class status (>= 500, outside 401/403/429) now records a transport-classified failure in the account ledger (B-W7-81); the response still propagates to the caller unchanged. Deliberately-benign compact verdicts (masked previous_response_not_found, budget exhaustion) now carry explicit neutral signals and the transport ledger respects them; real transport failures still record.
- Updated dependencies [[`846be77`](https://github.com/other-yuka/kyoli-gam/commit/846be77f4fd4622545c382febc27f88da15bf006)]:
  - opencode-multi-account-core@0.3.63

## 0.3.62

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.62

## 0.3.61

### Patch Changes

- [`2455330`](https://github.com/other-yuka/kyoli-gam/commit/2455330fdb4fd1e438ad0c7c7b066772cefcdefc) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the addAccount callers consume the typed outcome - the count-comparison probes are retired (B-W7-68 caller migration closed)
  
  The typed outcome API (`AddAccountResult` / `AddAccountError`) landed with the manager, but its callers never switched to it: every add still derived "was it added?" from a `getAccounts().length` delta around the call, a probe that reads cache state instead of the operation's outcome, and the fallback/migration store writes still ignored the store's honest boolean.
  
  The count-comparison probes are gone. The Codex callback wrapper and the Codex add-more loop, and the Anthropic callback wrapper, now consume the typed result directly: `added: true` keeps the "✅ Account added to multi-auth pool" print, a duplicate (`duplicate-refresh-token` / `store-duplicate`) keeps the honest "ℹ️ Account already exists" print, and a `credentials-replaced` outcome - which a count delta cannot see at all - now says so ("🔄 Credentials updated for an existing account") instead of masquerading as "already exists". A concurrent-duplicate add therefore reports from the typed outcome, never from a count that a concurrent writer can bend.
  
  The fallback persists (`persistFallback` in both packages) and the auth.json migration (`migrateFromAuthJson`) now honor the store's inserted boolean: on a concurrent-duplicate no-op the active pointer no longer moves to the never-inserted row, the migration reports "no import" instead of success, and the caller prints "ℹ️ Account already exists in the local account store (not re-added)" instead of the "✅ Account saved." lie - the residual silent-noop surface the B-W7-68 security audit named.
  
  Changeset covers the versioning trio per the PR-32/PR-43 precedent: the caller migrations live in the Codex and Anthropic packages, plus `migrateFromAuthJson` (re-exported by both) whose caller fix lives in the core package; the fixed group bumps all three together.
- Updated dependencies [[`2455330`](https://github.com/other-yuka/kyoli-gam/commit/2455330fdb4fd1e438ad0c7c7b066772cefcdefc)]:
  - opencode-multi-account-core@0.3.61

## 0.3.60

### Patch Changes

- [`9581d0f`](https://github.com/other-yuka/kyoli-gam/commit/9581d0fc7922f4881f0102674f868c957adaf1b1) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the multi-account-core migration/bootstrap/pool-config/lock silent failures surface typed and loud (B-W7-70/B-W7-71/B-W7-72/B-W7-73 closed)
  
  Four silent paths in the shared multi-account core could eat real failures and hand the caller a lie. The auth.json migration read swallowed every fs error and every corrupt shape into "nothing to migrate" (B-W7-70) - an unreadable or corrupt auth.json now rejects with a typed AuthMigrationReadError naming the path, the reason class ("unreadable" / "corrupt", fragment-free parse position only), and remediation; only a MISSING auth.json (ENOENT) reads as "nothing to migrate", because reporting nothing-to-migrate while the file holds real credentials strands them at first use with no signal anywhere, and entry-level gaps (no matching provider key, non-oauth entry, empty refresh) keep the legitimate `false` contract. The native plugin's bootstrap sync read auth.json through the same swallow-everything catch (B-W7-71) - a corrupt or unreadable file read as "no auth" and the sync then OVERWROTE the file's provider entry with the stored account, a misread that destroys on-disk credentials; the read now rejects with a typed BootstrapAuthReadError BEFORE the overwrite decision (the corrupt bytes are never clobbered by the failed sync either), while a well-formed file that simply holds no entry for the provider keeps the legitimate overwrite path. The pool/chain config source resolution swallowed the project-config probe's errors (B-W7-72) - any non-ENOENT failure (EACCES, ENOTDIR, ...) silently switched the config source from the project file to the global file, running the plugin on a different pool/chain configuration with zero indication; only a MISSING project config (ENOENT) falls through to the global file now, every other probe failure rejects naming the project path and the fs error code ("the config source is NOT silently switched"). The cross-process claims lock's acquire loop swallowed stat/rm failures on the existing lock in one catch (B-W7-73) - a stale lock that could not be inspected or cleared spun the unbounded for(;;) forever and writeClaim hung with no indication and no cause anywhere; the stale-break now fails typed with the landed LockAcquisitionError (reused from file-lock, B-W7-63's idiom) carrying the true cause, while the benign races (the lock vanishing between EEXIST and stat, another owner releasing or re-locking mid-removal) still retry quietly - the unbounded wait itself remains the cross-process contract for a LIVE lock held elsewhere, and the hang-forever-on-unremovable-stale-lock class is closed.
  
  Changeset covers the multi-account-core area per the PR-48/PR-34 core-area precedent (the same changed package): the fixed versioning trio by the changeset `fixed` config (core + anthropic + codex travel with multi-account-core), plus the @kyoli-gam cascade (gateway depends on @kyoli-gam/core which depends on multi-account-core; cli depends on gateway and core), which is why it is the mechanically-complete x6 and not the PR-26 mixed x3.

- [`a023c76`](https://github.com/other-yuka/kyoli-gam/commit/a023c7605a9ee48ef917eb9245109fd65dc211ea) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the claude-code medium silent degradations surface typed (B-W7-93/B-W7-94/B-W7-95/B-W7-96/B-W7-97/B-W7-98/B-W7-99/B-W7-100/B-W7-101/B-W7-102/B-W7-103/B-W7-104 closed)
  
  Twelve medium silent degradations in the claude-code provider now surface typed, following the PR-43 typed-error idioms. A failed `claude --version` probe used to silently relabel every fingerprint with the bundled version (B-W7-93) - the probe failure is now recorded as the typed `ClaudeCliVersionProbeError` naming the probe, the errno cause class, and the consequence, exposed via `cliVersionProbeFailure()`; the bundled-fallback return contract is retained (it is pinned by the anthropic-multi-account integration tests) but the version probe's consumers no longer mistake the fallback label for a reading of the installed CLI. An env override on the OAuth config that was set but invalid was silently dropped (B-W7-94) - detection now throws the typed `ClaudeCodeOAuthConfigOverrideError` naming every offending variable and the remediation, while unset or valid overrides keep the detection posture unchanged. A corrupt fingerprint cache whose quarantine rename failed re-failed silently on every read forever (B-W7-95) - the quarantine failure now throws the typed `FingerprintCacheQuarantineError` naming the cache path, the errno cause class, and the remediation, while a quarantinable corrupt cache still falls back to bundled unchanged. A chmod-hardening failure on the fingerprint cache abandoned a valid fresh fingerprint (B-W7-96) - only ENOENT (no cache file yet) stays a benign null; any other chmod failure now falls through to the read, whose own failure handling applies. A drift-check probe failure was reported as `drifted:false`, indistinguishable from verified-current (B-W7-97) - `detectDrift` now marks the result `probeFailed: true` with an unknown verdict message carrying the probe reason, and `checkCCCompat`'s unknown status message names the probe reason too; healthy-probe drift invariants keep their shape (the flag is absent off the probe-failure path, and `drifted` stays a boolean so the existing integration consumers compile unchanged - logging on `probeFailed` in the anthropic-multi-account integration is a deliberate follow-up for that package's lane). Unseeded CLI versions shipped a random 5-hex `cch` header per request (B-W7-98) - the billing header now composes the stable bundled placeholder (`00000`) instead of `randomCch()`, deterministic stamping still replaces it for seeded versions, and the stable placeholder ships for unseeded versions per the cch doctrine. A corrupt `~/.claude.json` yielded a per-restart-random device identity (B-W7-99) - an identity file that exists but cannot be read or parsed now fails typed as `ClaudeCodeIdentityReadError` naming every failed path and the remediation, a corrupt primary with a readable backup still resolves the backup, and only a home with no identity files at all keeps the benign process-stable fallback (fresh machine, no corruption). Missing bundled fingerprint fields were fabricated as a plausible-wrong client identity on every request (B-W7-100) - the identity-critical bundled fields (`cc_version`, `agent_identity`, `system_prompt`, `anthropic_beta`, and the user-agent/x-app/anthropic-version/browser-access/timeout header values) are now required at load, failing typed as `ClaudeCodeBundledFingerprintError` naming every missing field, with all fabricated fallback literals deleted from the provider and the shared request profile; `x-stainless-package-version` (absent from the bundled fingerprint by design) keeps its package-level constant. A token-endpoint error body was discarded, losing the `invalid_grant` reason (B-W7-101) - the typed `ClaudeCodeTokenEndpointError` now carries the status, the OAuth error code and description, and a body excerpt for non-JSON responses, with an explicit re-login remediation for `invalid_grant`; a 200 with a non-JSON body fails typed instead of degrading into a misleading missing-token error. A capture-server 500 left its reason unrecoverable (B-W7-102) - both the fingerprint capture and the drift-check capture server now record the server-side rejection and the clean-exit child's stderr excerpt, riding them on the typed capture failure (drift-check side: the reason lands in the failed capture check's detail). An evidence-write failure threw away a successful capture extraction (B-W7-103) - the typed reason now rides on the returned template as `evidenceWriteError` naming the path, the errno cause class, and the consequence, while the cache write strips the ride-along field so it never persists. The drift-check spawn ignored both the exit code and the child stderr (B-W7-104) - stderr is piped, the close event's exit code/signal are read, and a failing child rejects typed naming the code and an excerpt, so a crashed claude is never a trusted capture. The anthropic-multi-account `detectCliVersion`/`detectDrift`/`checkCCCompat` invariants and the fingerprint capture suite keep their pinned contracts under the new surfaces; the two sibling timeout flakes in that package's auth-loader suite under a fully serial local gate reproduce identically on untouched origin/main and are unrelated to these changes.
- Updated dependencies [[`9581d0f`](https://github.com/other-yuka/kyoli-gam/commit/9581d0fc7922f4881f0102674f868c957adaf1b1), [`a023c76`](https://github.com/other-yuka/kyoli-gam/commit/a023c7605a9ee48ef917eb9245109fd65dc211ea)]:
  - opencode-multi-account-core@0.3.60

## 0.3.59

### Patch Changes

- [`d516f72`](https://github.com/other-yuka/kyoli-gam/commit/d516f7267bf4dbdc342a4a3e5789075cc05518d0) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the gateway reset/store silent failures surface typed (B-W7-74/B-W7-75/B-W7-77/B-W7-78/B-W7-79 closed)
  
  Five gateway failure paths degraded silently. A malformed JSON body collapsed into "no body" (`readJsonBody` swallowing the parse error) and fell through to a misleading `provider_not_resolved` telling the caller to "provide a familiar provider model" when the body never parsed at all (B-W7-74) - a JSON `content-type` body that fails `json()` now fails typed as `invalid_json_body` 400 before routing, on both the provider flow and the admin `readJsonObject` flow, while GET/HEAD and non-JSON content types keep their legitimate no-body behavior. The 2-second Codex responses WebSocket peek raced its receive against a timeout, and when the timeout won the losing receiver stayed registered inside the websocket: the first message after the timeout was delivered to the abandoned promise and silently dropped, so the provider never saw it (B-W7-75) - the peek now returns the still-pending receive alongside the timed-out result and the routed socket wraps it in a `PendingGatewayWebSocket` whose first read consumes that same pending promise, so the first post-timeout message reaches the provider in order instead of dying in the losing receiver (an in-window message still routes through the preload unchanged). The bulk reset-expired loop omitted accounts whose `resetState` returned no record, making a partial reset failure look like a clean success listing (B-W7-77) - failed resets now fail the request typed as `account_reset_failed` 500 naming every failed account id, while a fully successful bulk reset still returns the reset records. The Codex reset-credit consume path papered over a failed local `resetState` with the stale pre-reset account record and answered `consumed: true` as if the local state had reset (B-W7-78) - a failed local reset now fails typed as `account_reset_failed` 500 stating the credit was consumed upstream while the stored record still reflects the pre-reset state, and a successful reset still flows into the usage refresh. The unconfigured-store admin routes answered success-shaped empties: sticky-session list returned a 200 empty list, delete answered a 404 for a session no store ever held, clear/purge answered "cleared 0", and request-log listing answered a 200 empty list (B-W7-79) - without the store each route now fails typed as `admin_store_not_configured` 503 naming the missing gateway option (`stickySessions` / `requestLogs`) and the remediation, matching the landed `admin_token_not_configured` doctrine, while configured stores answer with real data unchanged (`/admin/request-logs/clear` keeps its existing shape and is out of this row's scope).
  
  Changeset covers the gateway area per the PR-41 precedent: `@kyoli-gam/gateway` source changes cascade to `@kyoli-gam/cli` (workspace dependency), plus the fixed versioning trio.
- Updated dependencies [[`d516f72`](https://github.com/other-yuka/kyoli-gam/commit/d516f7267bf4dbdc342a4a3e5789075cc05518d0)]:
  - opencode-multi-account-core@0.3.59

## 0.3.58

### Patch Changes

- [`6fe51c8`](https://github.com/other-yuka/kyoli-gam/commit/6fe51c8a55b2d797e2432b9fa53b529cb410bd0d) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: Codex poll-budget and malformed-frame silent failures surface typed, never fabricated or buffered forever
  
  Three silent paths in the Codex ChatGPT provider surfaced success or silence where the upstream had actually failed. The file finalize poll loop returned the intermediate retry response as the final answer when the poll budget lapsed (B-W7-90) - the client received an HTTP 200 whose body still read `{"status":"retry"}`, indistinguishable from a completed upload; the lapse now surfaces typed as a 504 `file_finalize_timeout` response naming the poll budget and the retry status of the last upstream response, while a finalize that completes inside the budget returns upstream's payload unchanged. The Responses stream converters dropped malformed SSE data frames silently (B-W7-91) - a frame whose payload failed to parse was skipped mid-stream and the stream went on to deliver a fabricated complete answer (a `response.completed` finish chunk, or a collapsed 200 payload) even though content the upstream sent had been lost; both the chat-stream and collapsed-Responses converters now terminate with the typed `upstream_stream_truncated` mid-stream failure (the same vocabulary a stream that dies without a completion event already uses), so a corrupted stream can never masquerade as a complete response, while frames that are simply absent (`[DONE]`, comments, keep-alives) keep the existing silence. The WebSocket relay buffered a malformed `response.create` frame forever (B-W7-92) - a downstream text frame that announces a turn but is not valid JSON cannot ever become a turn, yet the relay buffered it into the replay set and sat waiting for an upstream that would never open; the relay now fails the socket typed with an `invalid_turn_frame` error envelope followed by a 1008 close instead of buffering, while parseable non-turn traffic keeps flowing exactly as before.
- Updated dependencies [[`6fe51c8`](https://github.com/other-yuka/kyoli-gam/commit/6fe51c8a55b2d797e2432b9fa53b529cb410bd0d)]:
  - opencode-multi-account-core@0.3.58

## 0.3.57

### Patch Changes

- [`f327938`](https://github.com/other-yuka/kyoli-gam/commit/f3279383f8839c40841d94cd01e18b7229a49c6c) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the identity and fingerprint silent degradations surface typed (B-W7-54/B-W7-55/B-W7-56/B-W7-57/B-W7-58 closed)
  
  Five spots in the anthropic multi-account plugin degraded silently. The OAuth login's identity resolution replaced a missing account identity with a random uuid (B-W7-54) - with no uuid from the token response and no readable local Claude identity, every login minted a fresh identity no stored account could match, so identity continuity broke on every re-login; a login with neither a token-carried uuid nor a stored local uuid now mints a fresh account uuid AND persists it to the local Claude identity store - the next login keeps the same identity (continuity via persistence; the random-UUID-per-login churn is gone), a uuid-bearing token still wins over the stored local uuid, a corrupt/unparsable identity file is never clobbered, and the deviceId random mint stays legitimate bootstrap behaviour. The Claude identity loader silently skipped unreadable `~/.claude.json` candidates (B-W7-55) - a present-but-unreadable or malformed candidate collapsed into the empty identity, disabling the session heartbeat with no signal anywhere; the loader now reports each skipped candidate as a typed read failure (`loadClaudeIdentityWithFailures`) naming the path and the cause, the plugin init surfaces them at error level naming the heartbeat consequence, while candidates that are simply absent stay legitimate silence and the empty identity remains the non-fatal contract. The auth menu's OAuth start swallowed its own failure (B-W7-56) - a bare catch replaced the real failure with the generic "Failed to start OAuth flow", so a probe-gate refusal looked identical to any other breakdown; the failed flow result now carries the actual cause sanitized of credential-shaped fragments, while the flow still ends in the non-fatal failed result. The plugin init's live fingerprint refresh logged its failure at debug level only (B-W7-57) - a failed refresh left the stale bundled fingerprint template in force with no signal anywhere; the failure now logs at error level naming that the stale bundled template remains in force, while the stale-template-in-force contract is unchanged. The release-PR classifier's manifest annotation swallowed manifest I/O errors (B-W7-58) - a manifest that could not be read or parsed came back without a packageName, which the classifier then misread as "package manifest differs from the release plan"; `addPackageNames` now fails loud naming the manifest path and the underlying cause, aborting the classification instead of emitting a wrong reason, while readable manifests still annotate and non-generated files pass through untouched.
- Updated dependencies [[`f327938`](https://github.com/other-yuka/kyoli-gam/commit/f3279383f8839c40841d94cd01e18b7229a49c6c)]:
  - opencode-multi-account-core@0.3.57

## 0.3.56

### Patch Changes

- [`6cf822d`](https://github.com/other-yuka/kyoli-gam/commit/6cf822dff3c7f0b0d56e1a82f17199015ce4405c) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the anthropic runtime silent degradations surface typed (B-W7-49/B-W7-50/B-W7-51/B-W7-52/B-W7-53 closed)
  
  Five spots in the anthropic multi-account plugin degraded silently. The bootstrap auth sync logged its failure at debug level only (B-W7-49) - a failed sync left the plugin running with zero synced accounts and no signal anywhere; the failure now logs at error level naming the phase and the consequence, while the non-fatal proceed contract is unchanged. The token refresh's auth persistence swallowed its own failure (B-W7-50) - `auth.set` rejecting after a successful refresh meant the refreshed credentials never reached the OpenCode auth store and the next process reloaded the stale token silently; the failure now logs at error level naming the account, while the in-flight request still proceeds with the fresh token. The post-exhaustion auth clear swallowed its own failure the same way (B-W7-51) - when every account was exhausted, a failed clear left stale credentials in the OpenCode auth store silently; the failure now logs at error level, and the rotation error still propagates. The session heartbeat's intentional silent catch never surfaced persistent failures (B-W7-52) - a resolved non-OK response (a post-revocation 401) was not even counted as a failure, so a dead token's heartbeat could fail forever with no signal; consecutive failures are now counted across both network errors and non-OK statuses (a stop-triggered abort still stays silent, and a success resets the streak), and once the streak reaches three the failure logs at error level carrying the count and the last status or error, resurfacing every ten additional consecutive failures while the outage lasts. The response reverse-lookup returned an unparseable success un-remapped (B-W7-53) - an application/json success whose body could not be parsed fell through the catch with pending tool lookups unresolved, so the client received upstream masked tool names it can never resolve; it now fails typed as an internal_error naming the stranded lookup, while error statuses keep their upstream semantics (the rotation and rate-limit handlers own those bodies), a response with no pending lookup passes through untouched, and a parseable success still reverse-maps.
- Updated dependencies [[`6cf822d`](https://github.com/other-yuka/kyoli-gam/commit/6cf822dff3c7f0b0d56e1a82f17199015ce4405c)]:
  - opencode-multi-account-core@0.3.56

## 0.3.55

### Patch Changes

- [`d691b43`](https://github.com/other-yuka/kyoli-gam/commit/d691b4314554694b3c109de7f79e521f8fdfae92) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the multi-account-core storage/claims/locks silent failures surface typed and loud (B-W7-59/B-W7-60/B-W7-61/B-W7-62/B-W7-63/B-W7-64/B-W7-65/B-W7-68 closed)
  
  Eight silent paths in the shared multi-account core could eat real failures and hand the caller a lie. The cross-process claims read swallowed every fs error and every corrupt shape into "no claims" (B-W7-59) - an EACCES or corrupt claims file now rejects with a typed ClaimsReadError naming path, reason class ("unreadable" / "parse"), and remediation; only a MISSING file reads as no-claims, because reading "no claims" while another process holds a live claim is the double-booking class. markAuthFailure ignored mutateStorageIfCredentialsMatch's boolean (B-W7-60) - a concurrent credential rewrite legitimately wins the race and the drop stays (applying a stale failure marker to re-authed credentials would be wrong), but it is no longer silent: the drop logs loud with the uuid and the verification instruction. The corrupt-storage pre-failure backup swallowed its own write failure (B-W7-61) - the backup summary is now carried on the CorruptStorageError (backupFailure field + message note: the original bytes remain in place, copy them manually before any repair) instead of losing the only recovery evidence invisibly. The directory lock's lease renewal swallowed utimes failures (B-W7-62) - a stolen or removed lease now fails the held work with a typed LockLeaseLostError (the critical section is no longer protected; the holder must not proceed unguarded; the work itself is not aborted - the holder learns typed and decides). removeIfStale swallowed its own failures (B-W7-63) - a stale lock that cannot be inspected or cleared (EACCES, ...) fails fast with a typed LockAcquisitionError carrying the true cause instead of burning every retry into the generic "Failed to acquire lock"; benign races (ENOENT / ENOTEMPTY / EEXIST - lock vanished or another owner re-locked mid-removal) still retry quietly. The executor's revocation check swallowed body-read failures into "not revoked" (B-W7-64) - a failed check now fails the attempt loud (console.error + toast) and routes through markAuthFailure, never success bookkeeping; a first-pass 403 that is not recognized as a revocation now logs loud before its success bookkeeping (the bookkeeping contract itself is pinned by the dependent executor suites and stays until the owning lane flips it - disclosed). A uuid-less (corrupt) account row silently burned retry iterations (B-W7-65) - the skip now logs and toasts loud and the exhausted-retries message names the corrupt-row skips alongside network errors. addAccount's three no-op paths were silent (B-W7-68) - credentials without a refresh token throw a typed AddAccountError; a duplicate refresh token (cache or store level) resolves a typed AddAccountResult ({added: false, reason}) and logs loud; the store's addAccount returns whether it inserted; callers (the auth handlers still count-comparing) keep compiling and behaving, and can now read the outcome instead of probing.
  
  Changeset covers the multi-account-core area per the PR-34 precedent (the same changed package): the fixed versioning trio by the changeset `fixed` config (core + anthropic + codex travel with multi-account-core), plus the @kyoli-gam cascade (gateway depends on @kyoli-gam/core which depends on multi-account-core; cli depends on gateway and core), which is why it is the mechanically-complete x6 and not the PR-26 mixed x3.
- Updated dependencies [[`d691b43`](https://github.com/other-yuka/kyoli-gam/commit/d691b4314554694b3c109de7f79e521f8fdfae92)]:
  - opencode-multi-account-core@0.3.55

## 0.3.54

### Patch Changes

- [`0bea164`](https://github.com/other-yuka/kyoli-gam/commit/0bea164063fec4ea46dca01e9b5f0ccd1ead24ce) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the Codex usage/jwt silent degradations surface typed (B-W7-66/B-W7-67/B-W7-69 closed)
  
  An unparsable access-token JWT made Codex `fetchProfile` return `ok: true` with a fabricated `free` plan tier, which both quota flows persisted over the account's real cached plan (B-W7-66 closed). The unparsable case now fails typed - the reason names the cause class (claims not a JSON object), states that the cached plan tier is preserved, and carries the remediation (re-authenticate to mint a fresh token) - and callers keep the cached tier exactly as they already do for other `ok: false` results. A parsable JWT with no plan claims still derives a real `free` tier; only the unparsable case changed.
  
  A reset-credit status response with HTTP 200 but no parsable `available_count` field read as zero credits, so the operator was told nothing is banked when the response shape was actually broken (B-W7-67 closed). The missing count now throws the typed `CodexResetCreditsShapeError` (status, cause class, remediation; the raw body is carried as a structured field like `CodexRateLimitResetError`, never interpolated), which the existing redemption error path prints loud. A genuine explicit `available_count: 0` still reads as an honest zero.
  
  The Codex token endpoint's `postTokenForm` swallowed a non-JSON 200 into `.catch(() => ({}))`, so schema validation failed with a generic `ValiError` while the real cause was discarded (B-W7-69 closed). The raw body is now parsed explicitly: invalid JSON throws the typed `CodexTokenResponseError` naming status, cause class, the sanitized tail-anchored parse position, and the remediation; a 200 body that fails `TokenResponseSchema` throws the same typed error naming the failed field and the structured schema vocabulary (kind, expected). The token endpoint's raw body is never attached to the error nor interpolated into any message - the surfaced cause carries status, field, and schema vocabulary only (the body can carry credential material; the raw-parse-message doctrine of record). The `Token request failed: ${status}` contract for non-OK statuses is unchanged.
  
  Changeset covers the fixed versioning trio per the [#28](https://github.com/other-yuka/kyoli-gam/issues/28)/[#32](https://github.com/other-yuka/kyoli-gam/issues/32) precedent (codex is a trio member). Only `opencode-codex-multi-account` source changed; nothing cascades - no package's manifest depends on `opencode-codex-multi-account` (verified by a dependency grep across all workspace package.json files).
- Updated dependencies [[`0bea164`](https://github.com/other-yuka/kyoli-gam/commit/0bea164063fec4ea46dca01e9b5f0ccd1ead24ce)]:
  - opencode-multi-account-core@0.3.54

## 0.3.53

### Patch Changes

- [`c0a73e7`](https://github.com/other-yuka/kyoli-gam/commit/c0a73e71c8601d21ca8043d2cec863e3f209e474) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: Codex Claude bridge unparseable upstream responses and unconvertible images fail typed, never fabricated or silently dropped (B-W7-20/B-W7-80 closed)
  
  An unparseable upstream 200 response (broken JSON, or JSON that is not an object) fell into `json().catch(() => undefined)` and `convertAnthropicMessageToResponsePayload` returned a bare response shell, which every response mode packaged as a completed empty result: the streaming path emitted `response.completed` with empty output, the non-streaming path returned the empty shell as a 200, and the compact path coerced the shell to `status: "completed"` - the fabrication class verified live in the PR-32 era. The unparseable case now returns a failed payload carrying the typed `upstream_error` ("Claude bridge received an unparseable upstream response."), so all three modes surface `response.failed` / `status: "failed"` and the caller decides fallback. Non-data-URL images (https URLs, missing `image_url`, non-base64 data URLs) were silently dropped from converted messages by `convertImageSource` returning `undefined`; per the bridge's image contract (matching the codex-chatgpt provider's base64-data-URL-only validation), unconvertible images now fail the conversion with a typed `invalid_request` 400 before the provider is called, and valid base64 data URLs still convert to Claude image blocks (guarded).
  
  Changeset covers the gateway area per the PR-41 precedent: `@kyoli-gam/gateway` source changes cascade to `@kyoli-gam/cli` (workspace dependency), plus the fixed versioning trio.

- [`b2e0bf2`](https://github.com/other-yuka/kyoli-gam/commit/b2e0bf260d98635490b2e46d88b2d218705eb47c) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: Codex WebSocket relay failures surface typed and terminal, never dropped frames or silent hangs
  
  The Codex WebSocket relay invoked its upstream event handlers with void, so a handler rejection (a downstream send failing because the client transport died, an account-store write throwing mid-relay) died as a silent unhandled rejection with the in-flight frame dropped and no failure signal anywhere (B-W7-42). Every relay handler rejection now surfaces typed through the provider trace channel carrying the failing handler and the underlying error message, so a dropped frame is observable instead of silent. The replay path also hung silently when every account was dead: a startup failure retired the current upstream and excluded its account, the failover loop found nothing left, and the relay returned as if the frame were handled - no terminal envelope, no close, the downstream client left waiting forever (B-W7-43). The exhausted-failover arm now terminates the relay downstream with the typed upstream_unavailable error envelope (the same vocabulary the initial-open path already uses) followed by a 1011 close, and the raw upstream failure frame is never forwarded past the terminal envelope.
- Updated dependencies [[`c0a73e7`](https://github.com/other-yuka/kyoli-gam/commit/c0a73e71c8601d21ca8043d2cec863e3f209e474), [`b2e0bf2`](https://github.com/other-yuka/kyoli-gam/commit/b2e0bf260d98635490b2e46d88b2d218705eb47c)]:
  - opencode-multi-account-core@0.3.53

## 0.3.52

### Patch Changes

- [`4fd9734`](https://github.com/other-yuka/kyoli-gam/commit/4fd973429f5674756c9303a8b76ee561825392a2) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the claude-code silent degradations surface typed (B-W7-44/B-W7-45/B-W7-46/B-W7-47 closed)
  
  Four spots in the claude-code provider degraded silently. The OAuth account-metadata refresh collapsed profile and usage fetch failures into `undefined` fields (B-W7-44) - a failed fetch was indistinguishable from a success that simply carried no data, so a stale email/plan/usage snapshot looked fresh; each failure now rides on the result as a typed error (`profileError`/`usageError`) naming the source, the message, and the cause, while the surviving source still lands and a full success carries neither error. The OAuth config detector caught everything its detection path threw (B-W7-45) - an unreadable or unhashable claude binary silently swapped the required OAuth config for the bundled constants; a read/hash failure now throws the typed `ClaudeCodeOAuthConfigReadError` naming the binary path, the errno cause class, and the remediation, while a missing binary (an availability result, not a failure) stays the legitimate fallback and a readable binary that scans to nothing still lands the fallback constants. The claude-code model catalog's outer catch ate exactly what the inner loop deliberately preserved (B-W7-46) - a rethrown non-credential selection failure or a network-level request failure was masked as an empty catalog silently serving the verified fallback list; those now fail loud to the caller, while the inner loop's preserved results (credential rotation via `CredentialUnavailableError`, non-401/403 statuses, unparseable bodies, no credentials available) keep serving the verified fallback catalog unchanged. The live fingerprint capture discarded its own purpose (B-W7-47) - a capture that succeeded but revealed the installed CLI drifted from the bundled fingerprint identity was thrown away as a silent null, leaving the stale bundled fingerprint in force with no signal; the drift now fails typed naming the drifted axes (agent identity / tool set) and the remediation, while a matching capture still writes the live cache and returns the template and a missing binary stays a legitimate null. The anthropic-multi-account fingerprint capture suite (a re-export of this module) keeps its Agent SDK-style-capture guard under the new contract: the capture is still rejected, the bundled template stays in force, and no cache is written - the rejection is typed instead of a silent null.

- [`a366669`](https://github.com/other-yuka/kyoli-gam/commit/a366669eb791d79d46940fdf1c3fcd45f1202f63) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: dashboard session releases surface failures typed, never as invisible rejections (B-W7-48 closed)
  
  The dashboard's session-release actions were invoked through `void`-discarded promises with no catch in the action callbacks, so a failed sticky-session delete or purge died as an unhandled rejection while the UI implied success. A failed release or purge now surfaces its error message in the dashboard's error banner (a 401 still routes to the admin token prompt instead), matching the account-action error handling.
- Updated dependencies [[`4fd9734`](https://github.com/other-yuka/kyoli-gam/commit/4fd973429f5674756c9303a8b76ee561825392a2), [`a366669`](https://github.com/other-yuka/kyoli-gam/commit/a366669eb791d79d46940fdf1c3fcd45f1202f63)]:
  - opencode-multi-account-core@0.3.52

## 0.3.51

### Patch Changes

- [`df13a0c`](https://github.com/other-yuka/kyoli-gam/commit/df13a0c32c9de87f16baabc6c38dbd56a7e063c3) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the raw-parse-message doctrine lands repo-wide - error surfaces name path, cause-class, remediation; raw parse-message fragments of file content never reach a surface
  
  JSON.parse failures were still handing V8's raw error message to error surfaces at five file-content sites and one credential-bearing response site. V8 parse errors quote a window of the input verbatim, so any `${error.message}` carries file content into logs/stderr - whatever that file later holds (file content drifts toward secrets; the surface cannot know tomorrow's schema). The plugin config (load and one-field update), the pool/chain config, the OpenCode account-import source, and the OAuth override file now fail with the fragment-free form: path + cause-class ("not valid JSON") + the sanitized parse position + the remediation. `opencode install` no longer lets a raw SyntaxError escape from a malformed opencode.json or auth.json - the auth file is credential-bearing, and the escaped parser message quoted a window of its content - those now fail typed with the same fragment-free form. The Anthropic token endpoint's invalid-JSON error no longer echoes the response body (`body=`/`details=`) - a malformed token response can carry credential material - and names url + cause-class + position + remediation instead. The parse-position extraction everywhere is now tail-anchored to V8's message-final "at position N (line L column C)" so payload digits the parser echoes verbatim (a file reading "position 4242" near the corruption) can never masquerade as a parser position; the helper lives in the new dependency-free `parse-error.ts` in multi-account-core and is byte-consistently mirrored in cli and anthropic-multi-account (no dependency between the packages). fs errno strings (ENOENT/EACCES) keep their interpolations - they name no file content. Deliberate provider-message FIELD extraction (e.g. the 429 enricher) is unchanged.
- Updated dependencies [[`df13a0c`](https://github.com/other-yuka/kyoli-gam/commit/df13a0c32c9de87f16baabc6c38dbd56a7e063c3)]:
  - opencode-multi-account-core@0.3.51

## 0.3.50

### Patch Changes

- [`37e2c50`](https://github.com/other-yuka/kyoli-gam/commit/37e2c508ba2f9b02f55b047c2d7cec5e29c462b8) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: corrupt account rows and failed schema migrations fail typed and loud, never silent (B-W7-35/B-W7-36 closed)
  
  A SQLite account row whose credentials_json or metadata_json column did not hold a JSON object was silently coerced to an empty record: the account loaded with garbage-or-empty credentials and only failed much later as an unexplained 401. Row parsing now throws a typed CorruptAccountRowError naming the account id, provider, kind, and the offending column, with a redacted parse-error summary (position only) as the cause - the raw parser message can embed payload fragments and is never surfaced; well-formed but non-object values (arrays, scalars, null) fail the same way instead of coercing. Separately, the schema migration wrapped every ALTER TABLE in a bare catch whose only justification was the duplicate-column steady state, so a locked database or an IO error was swallowed and the migration silently never happened; column absence is now detected by inspection (pragma table_info, the pattern request-logs.ts already uses) and ALTER TABLE failures propagate loud.
- Updated dependencies [[`37e2c50`](https://github.com/other-yuka/kyoli-gam/commit/37e2c508ba2f9b02f55b047c2d7cec5e29c462b8)]:
  - opencode-multi-account-core@0.3.50

## 0.3.49

### Patch Changes

- [`bc1b54a`](https://github.com/other-yuka/kyoli-gam/commit/bc1b54ad09ed244140d27210bab98e19a2df3bf3) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: an Anthropic account without a uuid can no longer claim a successful re-auth (B-W7-150 closed)
  
  The Anthropic re-auth flow skipped `replaceAccountCredentials` when the account record carried no uuid, yet still printed "re-authenticated successfully" - the freshly minted refresh token was silently dropped while the operator was told it was saved. The flow now fails typed: `ReauthIdentityMissingError` names the account and the missing identity, carries the remediation (delete the account, re-add it to mint a fresh identity, re-run), and the success print fires only after the credential replacement actually happened. A failing replacement still propagates and never reports success.

- [`ed6644b`](https://github.com/other-yuka/kyoli-gam/commit/ed6644bd3b9586ce9a3e29f8cef37263d5b3af53) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: Codex model-catalog failures surface typed, never masked as an empty success (the outage masking closed)
  
  The Codex provider's model-catalog fetch collapsed every failure mode into a successful empty list: a network-level request failure was swallowed and returned ok with zero models, any non-401/403 HTTP failure (a 5xx outage, a gateway error page) was swallowed the same way, and an unparseable JSON body was swallowed into an empty catalog. All three reached the model list as if the upstream had deliberately reported no models, so a real outage was served as the silent verified-fallback catalog with no failure signal (B-W7-41). All three now surface typed instead: a request that cannot complete throws the typed codex_model_catalog_network_error with the underlying failure as its cause, a non-401/403 HTTP failure throws the typed codex_model_catalog_error carrying the upstream status and its error message (the same reading the 401/403 arm already performs), and an unparseable body throws codex_model_catalog_unparseable with the parse error as its cause. The 401/403 arm keeps its exact prior semantics (typed access error feeding the next-account retry), and a 200 that parses cleanly but lists no models remains a legitimate empty catalog served through the verified-fallback posture, since a parseable response is upstream deliberately closing the catalog.
- Updated dependencies [[`bc1b54a`](https://github.com/other-yuka/kyoli-gam/commit/bc1b54ad09ed244140d27210bab98e19a2df3bf3), [`ed6644b`](https://github.com/other-yuka/kyoli-gam/commit/ed6644bd3b9586ce9a3e29f8cef37263d5b3af53)]:
  - opencode-multi-account-core@0.3.49

## 0.3.48

### Patch Changes

- [`d11e7ac`](https://github.com/other-yuka/kyoli-gam/commit/d11e7ac666ead8ae9be243fd696c54ba5445b8fd) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the scheduled usage refresh observes its result and emits failures loud (B-W7-33/B-W7-34 closed)
  
  A scheduled refresh cycle discarded its outcome: a crash escaped as an unhandled rejection and the cycle died with nothing emitted anywhere. The cycle now observes its result - failures surface on the error channel naming the failed and checked counts and the stale-snapshot consequence, a crash surfaces with its cause, and the schedule re-arms either way. The refresh error handler was optional and the default configuration wired nothing, so a failed refresh emitted nothing while the account's usage data silently aged; the default handler now emits the account, provider, status, and cause on the error channel, and callers wiring their own handler are unchanged.
- Updated dependencies [[`d11e7ac`](https://github.com/other-yuka/kyoli-gam/commit/d11e7ac666ead8ae9be243fd696c54ba5445b8fd)]:
  - opencode-multi-account-core@0.3.48

## 0.3.47

### Patch Changes

- [`2c57d58`](https://github.com/other-yuka/kyoli-gam/commit/2c57d582b76e6b4aa31ef10d97371310fe6e6a39) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: a Codex account without a uuid can no longer claim a successful re-auth (B-W7-31 closed)
  
  The Codex re-auth flow skipped `replaceAccountCredentials` when the account record carried no uuid, yet still printed "re-authenticated successfully" - the freshly minted refresh token was silently dropped while the operator was told it was saved. The flow now fails typed: `ReauthIdentityMissingError` names the account and the missing identity, carries the remediation (delete the account, re-add it to mint a fresh identity, re-run), and the success print fires only after the credential replacement actually happened. A failing replacement still propagates and never reports success.
- Updated dependencies [[`2c57d58`](https://github.com/other-yuka/kyoli-gam/commit/2c57d582b76e6b4aa31ef10d97371310fe6e6a39)]:
  - opencode-multi-account-core@0.3.47

## 0.3.46

### Patch Changes

- [`83ce963`](https://github.com/other-yuka/kyoli-gam/commit/83ce963fd4072471a7672453c32752bf6a639636) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: a usage-API outage degrades loudly, its reason never discarded (B-W7-32 closed)
  
  When the usage API was unreachable or returned an error, the rate-limit plane silently fell into its degraded routing posture (continuing on cached usage) and discarded the failure reason, so the outage was invisible and could persist with no indication. The outage now always lands on the error channel naming the account, the consequence (routing falls back to cached usage, which may be stale), and the cause, for both a thrown fetch error and a non-ok usage result.
- Updated dependencies [[`83ce963`](https://github.com/other-yuka/kyoli-gam/commit/83ce963fd4072471a7672453c32752bf6a639636)]:
  - opencode-multi-account-core@0.3.46

## 0.3.45

### Patch Changes

- [`c9d7c39`](https://github.com/other-yuka/kyoli-gam/commit/c9d7c3971e0a3da4030930a2779b4f2e153f0ba9) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: background refresh, executor network errors, and the OAuth browser spawn surface loud (B-W7-28/B-W7-29/B-W7-30 closed)
  
  A proactive-refresh crash was visible only with debug:true - tokens silently expired toward expiry with no visible cause; the crash and the failed auth-failure persist now land on the error channel naming the consequence. The executor's network-error path continued on the next account with only a quiet_mode-suppressed TUI toast, and the exhausted-retries message blamed "auth errors, rate limits, or token issues" even when every observed failure was a network error; network errors now always surface on the error channel and the exhausted message names the observed network causes. The Codex OAuth browser spawn discarded the exec error callback, so a missing/broken browser binary sat silently under a five-minute callback wait; the failure now logs immediately with the command, the cause, and the URL to open by hand.
- Updated dependencies [[`c9d7c39`](https://github.com/other-yuka/kyoli-gam/commit/c9d7c3971e0a3da4030930a2779b4f2e153f0ba9)]:
  - opencode-multi-account-core@0.3.45

## 0.3.44

### Patch Changes

- [`f7354a4`](https://github.com/other-yuka/kyoli-gam/commit/f7354a4b95bbfb0d5fb38e4311f0b186484a7618) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: config load/update and pool/chain config failures fail typed, never silently degrade (B-W7-21/B-W7-22/B-W7-23 closed)
  
  An unreadable, malformed, or schema-invalid plugin config silently became the defaults - quietly turning off claims, quotas, and refresh; it now fails typed naming the path and the cause (a missing file stays a legitimate fresh-install default). A one-field config update over a corrupt or unreadable file silently rewrote the whole file with only that field, destroying the rest; the update now refuses typed and leaves the file untouched. Pool/chain config parse or validation errors silently loaded as "no pools, no chains" - cascade failover off with zero indication; they now fail typed (a missing file stays legitimately empty).

- [`f181f13`](https://github.com/other-yuka/kyoli-gam/commit/f181f132db5afc98379df95bf290bc361d86531e) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the claim and persistence background writes surface failures loud, never silently (B-W7-24/B-W7-25/B-W7-26/B-W7-27 closed)
  
  A failed cross-process claim write was swallowed inside writeClaim itself, so the write resolved as-if-held and two processes could take the same account; it now rejects typed. The manager's fire-and-forget persistence writes - the claim write, the active-account persistence, the OpenCode auth sync, and the OpenCode auth clear - discarded every rejection with catch(() => {}), so stale or expired credentials silently persisted and memory diverged from disk on failure; every rejection now surfaces loud on the error channel naming the operation and the cause (the writes stay fire-and-forget by design - selection never blocks on persistence - but a failure is never silently ignored).
- Updated dependencies [[`f7354a4`](https://github.com/other-yuka/kyoli-gam/commit/f7354a4b95bbfb0d5fb38e4311f0b186484a7618), [`f181f13`](https://github.com/other-yuka/kyoli-gam/commit/f181f132db5afc98379df95bf290bc361d86531e)]:
  - opencode-multi-account-core@0.3.44

## 0.3.43

### Patch Changes

- [`314c630`](https://github.com/other-yuka/kyoli-gam/commit/314c63000499b4e39831cc6fed833ca661a95996) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the OAuth-drift CI gate is never green on inconclusive or broken probe infrastructure (B-W7-17 closed)
  
  The headless authorize probe repackaged Chromium-launch and navigation failures into an inconclusive verdict, and the contract summarized any inconclusive mix as drifted:false - so the CI gate exited 0 (green) precisely when the probe infrastructure was broken. Inconclusive verdicts now fail the gate (drifted true, naming the investigation), probe failures propagate as infrastructure failures with no report at all and a distinct exit 3, and only real classified verdicts drive the exit code through the report.
- Updated dependencies [[`314c630`](https://github.com/other-yuka/kyoli-gam/commit/314c63000499b4e39831cc6fed833ca661a95996)]:
  - opencode-multi-account-core@0.3.43

## 0.3.42

### Patch Changes

- [`508be3b`](https://github.com/other-yuka/kyoli-gam/commit/508be3b4cceb686e0b0e046c2490ae3cab7a2b8e) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: gateway websocket errors and failed sends surface typed, never silently degrade (B-W7-18/B-W7-19 closed)
  
  A socket error was repackaged as a clean close with no code, reason, or log; it now surfaces as a typed error message carrying the cause, and the Claude bridge answers it with a typed failure frame plus a 1011 close. A send over a non-OPEN socket silently discarded the data, leaving clients hanging on chunks that never arrived; sends over a dead socket now fail typed. The codex relay tears down its upstream on a client transport error instead of treating it as data.
- Updated dependencies [[`508be3b`](https://github.com/other-yuka/kyoli-gam/commit/508be3b4cceb686e0b0e046c2490ae3cab7a2b8e)]:
  - opencode-multi-account-core@0.3.42

## 0.3.41

### Patch Changes

- [`2c897e3`](https://github.com/other-yuka/kyoli-gam/commit/2c897e3fb7bf063f95af04869053053b131cf449) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the dead second transform entry point (with its silent failure path) is removed (B-W7-13 closed)
  
  transformRequestBodyWithLookup / transformRequestBody / extractRequestToolMaskMap were exported second entry points carrying the same swallow-the-failure path the live runtime transform had (closed in B-W7-12) - with zero production callers (verified repo-wide). The superseded wrappers are deleted outright; the request-transform test rows now compose the surviving exported mechanisms (buildUpstreamRequest + applyRequestToolMasking) directly, preserving every assertion.

- [`10fc89a`](https://github.com/other-yuka/kyoli-gam/commit/10fc89a2baa953a0f2fb31d9db84f15ee7a7c8f3) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the OAuth config detection fails typed on misconfiguration and failure, never silently runs the prod fallback (B-W7-14/B-W7-15/B-W7-16 closed)
  
  A set-but-missing ANTHROPIC_CC_PATH silently fell through to candidate auto-detection; it now fails typed naming the variable, the path, and the remediation. An unreadable or malformed OAuth override file was conflated with an absent override and silently ignored; it now fails typed naming the path (ENOENT stays a legitimate absent). A detection failure (unreadable binary, cache error) silently swapped in the hardcoded prod OAuth endpoints and memoized them with a source:"fallback" marker nothing ever read; the failure now propagates typed, memoization stays unset so a retry re-runs the detection, and only the no-binary-found path resolves the fallback.
- Updated dependencies [[`2c897e3`](https://github.com/other-yuka/kyoli-gam/commit/2c897e3fb7bf063f95af04869053053b131cf449), [`10fc89a`](https://github.com/other-yuka/kyoli-gam/commit/10fc89a2baa953a0f2fb31d9db84f15ee7a7c8f3)]:
  - opencode-multi-account-core@0.3.41

## 0.3.40

### Patch Changes

- [`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the plugin load and the fingerprint capture fail typed, never silently degrade (B-W7-07/B-W7-08 closed)
  
  The Anthropic plugin swallowed its lifecycle initialization failure (`lifecycle.load({type:"api"}).catch(() => {})`), so a corrupt or unreadable accounts store left the chat hooks running over an uninitialized lifecycle; the failure now propagates out of the plugin function and OpenCode surfaces the plugin load failure loudly. The fingerprint capture never read the spawned `claude --print` exit code or stderr, so a failing capture resolved like a success and the stale bundled fingerprint silently stayed in force; the spawn now pipes stderr and rejects with the exit code/signal plus a bounded excerpt, a claude that exits cleanly without reaching the capture server fails typed, and capture process failures propagate through `captureLiveTemplateAsync`/`refreshLiveFingerprintAsync` - null is reserved for the two legitimate forms (no claude binary; the bundled-mismatch guard).

- [`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the admin API fails closed and an outbound transform failure never leaks the original body (B-W7-11/B-W7-12 closed)
  
  The gateway's admin authorization failed open: an unset KYOLI_ADMIN_TOKEN silently disabled ALL /admin/* authorization and served the admin API to anyone. The admin API is now disabled without a configured token - /admin/* requests are answered with a typed 503 admin_token_not_configured naming the remediation - and a configured token behaves exactly as before (401 over a wrong token, 200 over the correct bearer or x-kyoli-admin-token header). The CLI's missing-token warning now says the routes are disabled, not unprotected.
  
  The anthropic runtime's outbound body transform swallowed every failure and sent the original UNTRANSFORMED body upstream - no masking, no client identity, and a response reverse lookup that could never match. A transform failure now fails the request typed (a 500 internal_error whose message names the transform failure); the original body never reaches the upstream, and well-formed requests transform exactly as before.
- Updated dependencies [[`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807), [`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807)]:
  - opencode-multi-account-core@0.3.40

## 0.3.39

### Patch Changes

- [`456ca46`](https://github.com/other-yuka/kyoli-gam/commit/456ca467f8523beccccc528551376093ee1ae9fe) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: the plugin load and the fingerprint capture fail typed, never silently degrade (B-W7-07/B-W7-08 closed)
  
  The Anthropic plugin swallowed its lifecycle initialization failure (`lifecycle.load({type:"api"}).catch(() => {})`), so a corrupt or unreadable accounts store left the chat hooks running over an uninitialized lifecycle; the failure now propagates out of the plugin function and OpenCode surfaces the plugin load failure loudly. The fingerprint capture never read the spawned `claude --print` exit code or stderr, so a failing capture resolved like a success and the stale bundled fingerprint silently stayed in force; the spawn now pipes stderr and rejects with the exit code/signal plus a bounded excerpt, a claude that exits cleanly without reaching the capture server fails typed, and capture process failures propagate through `captureLiveTemplateAsync`/`refreshLiveFingerprintAsync` - null is reserved for the two legitimate forms (no claude binary; the bundled-mismatch guard).
- Updated dependencies [[`456ca46`](https://github.com/other-yuka/kyoli-gam/commit/456ca467f8523beccccc528551376093ee1ae9fe)]:
  - opencode-multi-account-core@0.3.39

## 0.3.38

### Patch Changes

- [`a364cd1`](https://github.com/other-yuka/kyoli-gam/commit/a364cd1d523628e420f2cd50895dac963e083382) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: a dead Codex stream fails typed, never fabricates a clean response (the stream fabrication closed)
  
  The Codex bridge fabricated clean completions for broken upstream streams. The chat stream's flush path emitted a fabricated finish_reason "stop" chunk with a [DONE] marker whenever the upstream stream ended without a completion event, so a dead or truncated stream reached the client as a clean, successful completion (B-W7-02). The Responses collapse path returned ok: true with a synthesized "completed" response whenever the upstream body was empty, non-SSE, or entirely unparseable, so a transport failure reached the client as a fabricated completed response with no output (B-W7-03). Both paths now surface the typed account failure signal instead: the flush path terminates the chat stream with the standard SSE error frame plus [DONE] (the same form the mid-stream failure arm already emits), distinguishing a stream that died without emitting content (upstream_stream_died) from one that delivered content and then died (upstream_stream_truncated; the already-delivered content chunks are preserved), and the collapse path returns the typed transport failure (upstream_stream_unparseable) when zero valid frames were parsed while keeping a stream with valid frames but no output as a legitimate completed empty response.
- Updated dependencies [[`a364cd1`](https://github.com/other-yuka/kyoli-gam/commit/a364cd1d523628e420f2cd50895dac963e083382)]:
  - opencode-multi-account-core@0.3.38

## 0.3.37

### Patch Changes

- [`df183ea`](https://github.com/other-yuka/kyoli-gam/commit/df183ead01b70de708f5ddaaccf83dc56c9544b5) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: a failed account-store persist never claims success (the OAuth fallback catch-empty twins closed)
  
  The OAuth fallback persist previously swallowed the account-store write failure in a best-effort catch while the caller printed "Account saved." - claiming success for a credential that was never stored: the minted refresh token was dropped, the user believed the account was stored, and the next auth failed with no stored credential (B-W7-05, B-W7-06). The fallback persist now returns a typed outcome; on a store write failure (including the store's typed CorruptStorageError on a corrupt store, which rides the cause chain) the caller raises a typed PersistFallbackError carrying the account identity, the store's sanitized operator-facing message, and the partial-failure remediation (the token was minted but not stored; re-run the login, repairing the store first if it is corrupt) instead of the success print. The success print fires only after the write succeeds.
- Updated dependencies [[`df183ea`](https://github.com/other-yuka/kyoli-gam/commit/df183ead01b70de708f5ddaaccf83dc56c9544b5)]:
  - opencode-multi-account-core@0.3.37

## 0.3.36

### Patch Changes

- [`0ca7d81`](https://github.com/other-yuka/kyoli-gam/commit/0ca7d81b76dd3ef8aebc8b85ce171b71cd7592ec) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Fix: a corrupt accounts store fails closed and never destroys stored credentials
  
  The account store previously replaced a corrupt or unreadable accounts file with empty storage and wrote it back — destroying all stored credentials on disk. The store now fails closed with a typed CorruptStorageError (naming the file, the reason class, and the remediation) on every load and save path; no path overwrites a corrupt file with empty storage. The optional backupOnCorrupt flag preserves the corrupt bytes in a sidecar .corrupt.timestamp.bak (at the store's owner-only mode, retained to a bounded set) before the typed failure. The clear()/delete-all path read-first guards so a corrupt file refuses even there.
- Updated dependencies [[`0ca7d81`](https://github.com/other-yuka/kyoli-gam/commit/0ca7d81b76dd3ef8aebc8b85ce171b71cd7592ec)]:
  - opencode-multi-account-core@0.3.36

## 0.3.35

### Patch Changes

- Rebased the estate fork onto upstream other-yuka/kyoli-gam main (b51adf04401b78d56bd0a85b8d1c8b53424061ab) so the plugin carries the current upstream emulation, replacing the retired v1.0.0 (feat/v241-compat-poc) lineage entirely. Restored the estate plugin wiring: the monorepo root package main now points at packages/anthropic-multi-account/dist/index.js. Estate ratification release for matthew-dresden/opencode-anthropic-multi-account.

## 0.3.34



### Patch Changes

- [#468](https://github.com/other-yuka/kyoli-gam/pull/468) [`710ef74`](https://github.com/other-yuka/kyoli-gam/commit/710ef74cb792df3b5f96c49838f819c5afdc3a58) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.272` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.34

## 0.3.33

### Patch Changes

- [#465](https://github.com/other-yuka/kyoli-gam/pull/465) [`fb795b4`](https://github.com/other-yuka/kyoli-gam/commit/fb795b475a54e448f84740111b3fca285a196fbd) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.271` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.33

## 0.3.32

### Patch Changes

- [#462](https://github.com/other-yuka/kyoli-gam/pull/462) [`0aac4eb`](https://github.com/other-yuka/kyoli-gam/commit/0aac4eb3f712684a01a2a0f582048f935f7032d2) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.270` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.32

## 0.3.31

### Patch Changes

- [#457](https://github.com/other-yuka/kyoli-gam/pull/457) [`64b0697`](https://github.com/other-yuka/kyoli-gam/commit/64b0697cf6ab67c4e16ca7588ad5d6d2f1ce0f17) Thanks [@other-yuka](https://github.com/other-yuka)! - Guard Anthropic request normalization against non-record content entries, discard nested text blocks with invalid text, and remove the unavailable `gpt-5.4-mini` Codex fallback model.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.31

## 0.3.30

### Patch Changes

- [#455](https://github.com/other-yuka/kyoli-gam/pull/455) [`ec29029`](https://github.com/other-yuka/kyoli-gam/commit/ec29029151d99e052f896926b06ed2af2514c056) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.269` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.30

## 0.3.29

### Patch Changes

- [#453](https://github.com/other-yuka/kyoli-gam/pull/453) [`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086) Thanks [@other-yuka](https://github.com/other-yuka)! - Use active quota windows, provider utilization claims, and distinct Retry-After cooldowns for Claude rate limits. Prevent stale success and usage results from restoring cleared limits across shared and gateway account paths.

- [#452](https://github.com/other-yuka/kyoli-gam/pull/452) [`47d1f33`](https://github.com/other-yuka/kyoli-gam/commit/47d1f333f26deac765f440cf35ed4c870312e2c7) Thanks [@other-yuka](https://github.com/other-yuka)! - Filter the unsupported Claude tool-change beta by model family and preserve canonical aliases for dated Claude 4.6+ catalog entries.
- Updated dependencies [[`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086)]:
  - opencode-multi-account-core@0.3.29

## 0.3.28

### Patch Changes

- [#449](https://github.com/other-yuka/kyoli-gam/pull/449) [`3133456`](https://github.com/other-yuka/kyoli-gam/commit/313345694cfe839d21d92cb84e2a444d2293853d) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.268` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.28

## 0.3.27

### Patch Changes

- [#443](https://github.com/other-yuka/kyoli-gam/pull/443) [`3ca389e`](https://github.com/other-yuka/kyoli-gam/commit/3ca389ed49d61654491870c3aff5a2958e8b03bc) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.267` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.27

## 0.3.26

### Patch Changes

- [#441](https://github.com/other-yuka/kyoli-gam/pull/441) [`85f6275`](https://github.com/other-yuka/kyoli-gam/commit/85f627524d480c6a32fd1ab1a04bcf6bcb6fe954) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.266` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.26

## 0.3.25

### Patch Changes

- [#439](https://github.com/other-yuka/kyoli-gam/pull/439) [`c30ced6`](https://github.com/other-yuka/kyoli-gam/commit/c30ced653bee43176f048c0ef77ddf02fd99f61a) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.265` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.25

## 0.3.24

### Patch Changes

- [#437](https://github.com/other-yuka/kyoli-gam/pull/437) [`dd8ee04`](https://github.com/other-yuka/kyoli-gam/commit/dd8ee040be69bf142ca4f7e688392385d5532fcc) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.263` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.24

## 0.3.23

### Patch Changes

- [#432](https://github.com/other-yuka/kyoli-gam/pull/432) [`425323f`](https://github.com/other-yuka/kyoli-gam/commit/425323fa1f38844e14b0918344bfb9fa735c8e87) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.263` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.23

## 0.3.22

### Patch Changes

- [#430](https://github.com/other-yuka/kyoli-gam/pull/430) [`ee00148`](https://github.com/other-yuka/kyoli-gam/commit/ee00148b46f7a2c67ece98392c5bd7e36aa66224) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.263` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.22

## 0.3.21

### Patch Changes

- [#426](https://github.com/other-yuka/kyoli-gam/pull/426) [`5012833`](https://github.com/other-yuka/kyoli-gam/commit/5012833bec31195ee75e5be646ad8f570b2dc59a) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.261` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.21

## 0.3.20

### Patch Changes

- [#424](https://github.com/other-yuka/kyoli-gam/pull/424) [`5fb745d`](https://github.com/other-yuka/kyoli-gam/commit/5fb745db59106d90f2ede5d61fefb4a12c9009b8) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.260` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.20

## 0.3.19

### Patch Changes

- [#422](https://github.com/other-yuka/kyoli-gam/pull/422) [`1d26fe5`](https://github.com/other-yuka/kyoli-gam/commit/1d26fe5832a9aa54de1e922f2cfe9709f1a93744) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.260` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.19

## 0.3.18

### Patch Changes

- [#418](https://github.com/other-yuka/kyoli-gam/pull/418) [`3877709`](https://github.com/other-yuka/kyoli-gam/commit/38777096a79a79f55179ffe8913b959beba5edc8) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.259` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.18

## 0.3.17

### Patch Changes

- [#416](https://github.com/other-yuka/kyoli-gam/pull/416) [`7643492`](https://github.com/other-yuka/kyoli-gam/commit/764349210769942c2db2e1b3a58bfa5346f44c9b) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.258` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.17

## 0.3.16

### Patch Changes

- [#414](https://github.com/other-yuka/kyoli-gam/pull/414) [`e89c83d`](https://github.com/other-yuka/kyoli-gam/commit/e89c83d0000924c09029fb7c10d053641dd413f1) Thanks [@other-yuka](https://github.com/other-yuka)! - Handle Claude Code Fable live fingerprint captures whose system prompt is split into a reporting-outcomes block and the remaining prompt.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.16

## 0.3.15

### Patch Changes

- [#409](https://github.com/other-yuka/kyoli-gam/pull/409) [`4c9e050`](https://github.com/other-yuka/kyoli-gam/commit/4c9e050aa2e97187b2c596525c8d4ce48eef0a5a) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.252` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.15

## 0.3.14

### Patch Changes

- [#406](https://github.com/other-yuka/kyoli-gam/pull/406) [`d60be19`](https://github.com/other-yuka/kyoli-gam/commit/d60be199f97224b46aaf25559eb42e7963fed362) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.252` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.14

## 0.3.13

### Patch Changes

- [#399](https://github.com/other-yuka/kyoli-gam/pull/399) [`f3bf2f3`](https://github.com/other-yuka/kyoli-gam/commit/f3bf2f3ec6145b6e0b24dbc91d20333dd6ea4142) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.251` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.13

## 0.3.12

### Patch Changes

- [#397](https://github.com/other-yuka/kyoli-gam/pull/397) [`cf45919`](https://github.com/other-yuka/kyoli-gam/commit/cf45919156898709015d8ec56c3db8a116c4434b) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.250` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.12

## 0.3.11

### Patch Changes

- [#395](https://github.com/other-yuka/kyoli-gam/pull/395) [`2c8305e`](https://github.com/other-yuka/kyoli-gam/commit/2c8305ebdca3ee65352b6e9b878f4554ca63526f) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.248` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.11

## 0.3.10

### Patch Changes

- [#393](https://github.com/other-yuka/kyoli-gam/pull/393) [`ddf4170`](https://github.com/other-yuka/kyoli-gam/commit/ddf4170f9c6a91b44688375b4520b1f202dd651e) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.247` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.10

## 0.3.9

### Patch Changes

- [#390](https://github.com/other-yuka/kyoli-gam/pull/390) [`9fd58ff`](https://github.com/other-yuka/kyoli-gam/commit/9fd58fffc15a77d3f6052aaf305f229fde2ac46b) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.246` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.9

## 0.3.8

### Patch Changes

- [#388](https://github.com/other-yuka/kyoli-gam/pull/388) [`319fc92`](https://github.com/other-yuka/kyoli-gam/commit/319fc92cb61ac506fa6ca27e927de4618e514623) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.245` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.8

## 0.3.7

### Patch Changes

- [#384](https://github.com/other-yuka/kyoli-gam/pull/384) [`3f39c1b`](https://github.com/other-yuka/kyoli-gam/commit/3f39c1b1c773c3ee2443157dbb84756a17aa0c8e) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.243` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.7

## 0.3.6

### Patch Changes

- [#378](https://github.com/other-yuka/kyoli-gam/pull/378) [`b04968d`](https://github.com/other-yuka/kyoli-gam/commit/b04968db80f75baa7c44fe609913fe858db20e3f) Thanks [@other-yuka](https://github.com/other-yuka)! - Reject invalid Claude text blocks and prevent automated fingerprint rebakes from silently removing bundled tools.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.6

## 0.3.5

### Patch Changes

- [#376](https://github.com/other-yuka/kyoli-gam/pull/376) [`18657a4`](https://github.com/other-yuka/kyoli-gam/commit/18657a4629db1bcdf03eedb72c130bb33a7cfcaa) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve Claude Code fingerprint and message contracts while making shared refresh leases owner-safe.
- Updated dependencies [[`18657a4`](https://github.com/other-yuka/kyoli-gam/commit/18657a4629db1bcdf03eedb72c130bb33a7cfcaa)]:
  - opencode-multi-account-core@0.3.5

## 0.3.4

### Patch Changes

- [#373](https://github.com/other-yuka/kyoli-gam/pull/373) [`b77e6fe`](https://github.com/other-yuka/kyoli-gam/commit/b77e6fe7fae1d477e73315b2f74c29dc4ff74c4c) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.241` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.4

## 0.3.3

### Patch Changes

- [#371](https://github.com/other-yuka/kyoli-gam/pull/371) [`8de8f5b`](https://github.com/other-yuka/kyoli-gam/commit/8de8f5b640acc4a071dcdeda90257ba15221dc97) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.240` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.3

## 0.3.2

### Patch Changes

- [#368](https://github.com/other-yuka/kyoli-gam/pull/368) [`548fee3`](https://github.com/other-yuka/kyoli-gam/commit/548fee3c35b7dc0c6ae7592b0666c37b5197cb87) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.239` after exact-version live capture detected wire-shape drift.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.2

## 0.3.1

### Patch Changes

- [#366](https://github.com/other-yuka/kyoli-gam/pull/366) [`6b4405b`](https://github.com/other-yuka/kyoli-gam/commit/6b4405b66119dbf28585565bb011e628ccae234b) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.238` after exact-version live capture proved the wire shape unchanged.
- Updated dependencies []:
  - opencode-multi-account-core@0.3.1

## 0.3.0

### Minor Changes

- [#363](https://github.com/other-yuka/kyoli-gam/pull/363) [`9bd0fba`](https://github.com/other-yuka/kyoli-gam/commit/9bd0fba5ed5af4390b974fa7f6960031cd4af93f) Thanks [@other-yuka](https://github.com/other-yuka)! - Align the OpenCode plugin Node.js runtime range with their existing dependency graph.

### Patch Changes

- [#361](https://github.com/other-yuka/kyoli-gam/pull/361) [`d07f85f`](https://github.com/other-yuka/kyoli-gam/commit/d07f85f5068b8e8403c44931d7221c4ee8335566) Thanks [@other-yuka](https://github.com/other-yuka)! - Deduplicate OAuth refreshes across plugin processes and persist the winning rotated credentials for every caller.
- Updated dependencies [[`d07f85f`](https://github.com/other-yuka/kyoli-gam/commit/d07f85f5068b8e8403c44931d7221c4ee8335566)]:
  - opencode-multi-account-core@0.3.0

## 0.2.127

### Patch Changes

- [#356](https://github.com/other-yuka/kyoli-gam/pull/356) [`a27705f`](https://github.com/other-yuka/kyoli-gam/commit/a27705f93ced57056a2f3ccc2e0c5eebab0e8beb) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.237` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.127

## 0.2.126

### Patch Changes

- [#354](https://github.com/other-yuka/kyoli-gam/pull/354) [`6250640`](https://github.com/other-yuka/kyoli-gam/commit/6250640d61431c35f94eb46a9085df61288a8ab4) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.236` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.126

## 0.2.125

### Patch Changes

- [#352](https://github.com/other-yuka/kyoli-gam/pull/352) [`7fbfd5f`](https://github.com/other-yuka/kyoli-gam/commit/7fbfd5f6f94a32807f5d78a96e85192f44c36f1a) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.235` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.125

## 0.2.124

### Patch Changes

- [#349](https://github.com/other-yuka/kyoli-gam/pull/349) [`77600f3`](https://github.com/other-yuka/kyoli-gam/commit/77600f3c1c1991af6efb6a90497bf50fd73893eb) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.235` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.124

## 0.2.123

### Patch Changes

- [#347](https://github.com/other-yuka/kyoli-gam/pull/347) [`ac8b2b3`](https://github.com/other-yuka/kyoli-gam/commit/ac8b2b3b30c77b5915bd397b891630ce6c969c01) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.234` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.123

## 0.2.122

### Patch Changes

- [#338](https://github.com/other-yuka/kyoli-gam/pull/338) [`66d3da0`](https://github.com/other-yuka/kyoli-gam/commit/66d3da04dbfb2ea2e90469e64945760cf8ebfe4f) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve config-scoped Claude Code task tool names when headless fingerprint capture omits them.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.122

## 0.2.121

### Patch Changes

- [#335](https://github.com/other-yuka/kyoli-gam/pull/335) [`c0013e0`](https://github.com/other-yuka/kyoli-gam/commit/c0013e06a99f518b545fe22cd7e011aac67359e0) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.233` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.121

## 0.2.120

### Patch Changes

- [#323](https://github.com/other-yuka/kyoli-gam/pull/323) [`5b1065b`](https://github.com/other-yuka/kyoli-gam/commit/5b1065b4ab295de16a6fef2222908e5df0d7e9b7) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.232` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.120

## 0.2.119

### Patch Changes

- [#321](https://github.com/other-yuka/kyoli-gam/pull/321) [`7490e0e`](https://github.com/other-yuka/kyoli-gam/commit/7490e0e01cde9a689f3c4b3e60354be12621f30a) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.231` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.119

## 0.2.118

### Patch Changes

- [#319](https://github.com/other-yuka/kyoli-gam/pull/319) [`18fd21f`](https://github.com/other-yuka/kyoli-gam/commit/18fd21f0f10e7c23b85a304706fc60f56db8c650) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.231` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.118

## 0.2.117

### Patch Changes

- [#316](https://github.com/other-yuka/kyoli-gam/pull/316) [`724b84f`](https://github.com/other-yuka/kyoli-gam/commit/724b84f177abe4c2d2090c1015054cd1b10ae7f2) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.229` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.117

## 0.2.116

### Patch Changes

- [#314](https://github.com/other-yuka/kyoli-gam/pull/314) [`fb4196a`](https://github.com/other-yuka/kyoli-gam/commit/fb4196ad9fb7e5da58d9d0310a69b83ebe051bfa) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.228` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.116

## 0.2.115

### Patch Changes

- [#312](https://github.com/other-yuka/kyoli-gam/pull/312) [`c6834c2`](https://github.com/other-yuka/kyoli-gam/commit/c6834c2976dbad8d1f3cdc9f3453fbf4d479d594) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.227` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.115

## 0.2.114

### Patch Changes

- [#310](https://github.com/other-yuka/kyoli-gam/pull/310) [`55835ad`](https://github.com/other-yuka/kyoli-gam/commit/55835ad6b0ce35ff1955438a56a92ca50c6fc505) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.226` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.114

## 0.2.113

### Patch Changes

- [#304](https://github.com/other-yuka/kyoli-gam/pull/304) [`3301c75`](https://github.com/other-yuka/kyoli-gam/commit/3301c7580b8a5a2eb2bd6f93469b13014768016d) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.226` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.113

## 0.2.112

### Patch Changes

- [#302](https://github.com/other-yuka/kyoli-gam/pull/302) [`9d95754`](https://github.com/other-yuka/kyoli-gam/commit/9d95754e20a48cd8c68a988942195ec7bb461bcc) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.225` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.112

## 0.2.111

### Patch Changes

- [#299](https://github.com/other-yuka/kyoli-gam/pull/299) [`5ab6f28`](https://github.com/other-yuka/kyoli-gam/commit/5ab6f2885d251dca5d161c2412a7e1012e68933d) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.224` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.111

## 0.2.110

### Patch Changes

- [#297](https://github.com/other-yuka/kyoli-gam/pull/297) [`4d2c004`](https://github.com/other-yuka/kyoli-gam/commit/4d2c0045749d2b908d61cf7028292f6a409920cd) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.223` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.110

## 0.2.109

### Patch Changes

- [#295](https://github.com/other-yuka/kyoli-gam/pull/295) [`f2373de`](https://github.com/other-yuka/kyoli-gam/commit/f2373deb669175a2c22b298fda8cb4d40b65fcfd) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.222` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.109

## 0.2.108

### Patch Changes

- [#293](https://github.com/other-yuka/kyoli-gam/pull/293) [`8c08de7`](https://github.com/other-yuka/kyoli-gam/commit/8c08de7a217ab359672d02b20d60a9434fe9948e) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.221` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.108

## 0.2.107

### Patch Changes

- [#291](https://github.com/other-yuka/kyoli-gam/pull/291) [`452b808`](https://github.com/other-yuka/kyoli-gam/commit/452b808d4b586c593de52eeabbe997fc3b3fa49b) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.221` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.107

## 0.2.106

### Patch Changes

- [#286](https://github.com/other-yuka/kyoli-gam/pull/286) [`ff2ff5e`](https://github.com/other-yuka/kyoli-gam/commit/ff2ff5ea4cfb4b1d6731777f888154bc8bd83c83) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.220` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.106

## 0.2.105

### Patch Changes

- [#284](https://github.com/other-yuka/kyoli-gam/pull/284) [`c4087ef`](https://github.com/other-yuka/kyoli-gam/commit/c4087efd3d24d36270040dc2979e42bf5f84584c) Thanks [@other-yuka](https://github.com/other-yuka)! - Bind Claude Code captures to their spawned requests and restrict live fingerprint caches to owner access.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.105

## 0.2.104

### Patch Changes

- [#273](https://github.com/other-yuka/kyoli-gam/pull/273) [`7f0b201`](https://github.com/other-yuka/kyoli-gam/commit/7f0b201a0fba64d5f442dc4d480163578651637a) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.220` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.104

## 0.2.103

### Patch Changes

- [#271](https://github.com/other-yuka/kyoli-gam/pull/271) [`8cbc8cb`](https://github.com/other-yuka/kyoli-gam/commit/8cbc8cb678fec9781dc964f99a2faa35e8e1dea5) Thanks [@other-yuka](https://github.com/other-yuka)! - Align Claude Code Opus 5 model, prompt, beta, and effort-recovery contracts.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.103

## 0.2.102

### Patch Changes

- [#269](https://github.com/other-yuka/kyoli-gam/pull/269) [`36e8ee9`](https://github.com/other-yuka/kyoli-gam/commit/36e8ee970cc24b8ab6268bc2d3675df6c688f5ee) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.220` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.102

## 0.2.101

### Patch Changes

- [#267](https://github.com/other-yuka/kyoli-gam/pull/267) [`852a326`](https://github.com/other-yuka/kyoli-gam/commit/852a326cdcecfcfda0271d0c00a737d921990358) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.219` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.101

## 0.2.100

### Patch Changes

- [#265](https://github.com/other-yuka/kyoli-gam/pull/265) [`e5e8cca`](https://github.com/other-yuka/kyoli-gam/commit/e5e8ccabf6be290a423068ec52ee8a2d109461b5) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.218` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.100

## 0.2.99

### Patch Changes

- [#262](https://github.com/other-yuka/kyoli-gam/pull/262) [`38631c5`](https://github.com/other-yuka/kyoli-gam/commit/38631c55c0cb42f411f35ff0a566dbfa923a28d4) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.217` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.99

## 0.2.98

### Patch Changes

- [#260](https://github.com/other-yuka/kyoli-gam/pull/260) [`3de792f`](https://github.com/other-yuka/kyoli-gam/commit/3de792f5d0af35a9c01ac6b2fa2456948f4aba7e) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.216` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.98

## 0.2.97

### Patch Changes

- [#254](https://github.com/other-yuka/kyoli-gam/pull/254) [`781908c`](https://github.com/other-yuka/kyoli-gam/commit/781908ce7ca1a94782da3441c5c84fcaaaf58ba3) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.215` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.97

## 0.2.96

### Patch Changes

- [#251](https://github.com/other-yuka/kyoli-gam/pull/251) [`f06651f`](https://github.com/other-yuka/kyoli-gam/commit/f06651f6a676814b39d8697e0c65fe69cc25aa67) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code version labels for `@anthropic-ai/claude-code@2.1.214` after exact-version live capture proved the wire shape unchanged.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.96

## 0.2.95

### Patch Changes

- [#248](https://github.com/other-yuka/kyoli-gam/pull/248) [`f4b7fac`](https://github.com/other-yuka/kyoli-gam/commit/f4b7facf7b95d78b829aa7cb61dc819347ebeff2) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.212` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.95

## 0.2.94

### Patch Changes

- [#246](https://github.com/other-yuka/kyoli-gam/pull/246) [`de6d88b`](https://github.com/other-yuka/kyoli-gam/commit/de6d88bf314632b0fd2ee7d2550c37e5083bdac3) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve valid one-hour Claude prompt-cache TTL requests while keeping five minutes as the fallback.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.94

## 0.2.93

### Patch Changes

- [#244](https://github.com/other-yuka/kyoli-gam/pull/244) [`4ec8a5b`](https://github.com/other-yuka/kyoli-gam/commit/4ec8a5bece9223c9ebb45c380302645dfae3103c) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.211` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.93

## 0.2.92

### Patch Changes

- [#242](https://github.com/other-yuka/kyoli-gam/pull/242) [`0fcc016`](https://github.com/other-yuka/kyoli-gam/commit/0fcc01607de09a49633570a2774933b3e69cc418) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.210` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.92

## 0.2.91

### Patch Changes

- [#238](https://github.com/other-yuka/kyoli-gam/pull/238) [`f33e8f4`](https://github.com/other-yuka/kyoli-gam/commit/f33e8f4c71fe77a245e9d777c35d0f5cd8973f34) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.210` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.91

## 0.2.90

### Patch Changes

- [#233](https://github.com/other-yuka/kyoli-gam/pull/233) [`211ef8a`](https://github.com/other-yuka/kyoli-gam/commit/211ef8ab3449d61cc72d481c256a44415cdd1404) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.208` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.90

## 0.2.89

### Patch Changes

- [#231](https://github.com/other-yuka/kyoli-gam/pull/231) [`8cd7284`](https://github.com/other-yuka/kyoli-gam/commit/8cd72840da552a95f154c02ac3a9be71701e5013) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.208` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.89

## 0.2.88

### Patch Changes

- [#226](https://github.com/other-yuka/kyoli-gam/pull/226) [`61605a6`](https://github.com/other-yuka/kyoli-gam/commit/61605a62941234b99389ade576f87ce6b525d71d) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.207` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.88

## 0.2.87

### Patch Changes

- [#223](https://github.com/other-yuka/kyoli-gam/pull/223) [`f029468`](https://github.com/other-yuka/kyoli-gam/commit/f029468be9709e5ed5418fd49684d306256f801e) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.207` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.87

## 0.2.86

### Patch Changes

- [#211](https://github.com/other-yuka/kyoli-gam/pull/211) [`8db3452`](https://github.com/other-yuka/kyoli-gam/commit/8db3452fd5b558f165aab2ed3267bc3e789c31dd) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.206` after exact-version live capture detected wire-shape drift.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.86

## 0.2.85

### Patch Changes

- [#196](https://github.com/other-yuka/kyoli-gam/pull/196) [`5d30faf`](https://github.com/other-yuka/kyoli-gam/commit/5d30faf5b20741280520bcffa89b8cb42e20449c) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the Claude Code fingerprint for `@anthropic-ai/claude-code@2.1.206`, preserve the Sonnet 5 mid-conversation beta, share prompt scrubbing across drift doctors, and keep generated doctor commands runnable.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.85

## 0.2.84

### Patch Changes

- Updated dependencies [[`67b3b4e`](https://github.com/other-yuka/kyoli-gam/commit/67b3b4efef3426c56b8212b6256e4d5151375393)]:
  - opencode-multi-account-core@0.2.84

## 0.2.83

### Patch Changes

- [#187](https://github.com/other-yuka/kyoli-gam/pull/187) [`aea4a3f`](https://github.com/other-yuka/kyoli-gam/commit/aea4a3ff7a09965ef9c5afd11aedd5c323bd9f28) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh the Claude Code fingerprint from a clean live runner and exclude host language settings from future captures.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.83

## 0.2.82

### Patch Changes

- [#184](https://github.com/other-yuka/kyoli-gam/pull/184) [`1ca1e76`](https://github.com/other-yuka/kyoli-gam/commit/1ca1e76d23331947c0911c1ecc0c720ad14f4e06) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code live fingerprint metadata for `@anthropic-ai/claude-code@2.1.205`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.82

## 0.2.81

### Patch Changes

- [#180](https://github.com/other-yuka/kyoli-gam/pull/180) [`670f55b`](https://github.com/other-yuka/kyoli-gam/commit/670f55b0d5b34d3fa54141758580ab76cd906326) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the bundled Claude Code fingerprint from a live Claude Code 2.1.204 capture and advance the max-tested compatibility range.

- [#182](https://github.com/other-yuka/kyoli-gam/pull/182) [`c54587d`](https://github.com/other-yuka/kyoli-gam/commit/c54587d61b893e4c4ee7390c4bd2393aab3bcf66) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility and bundled version metadata for `@anthropic-ai/claude-code@2.1.205`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.81

## 0.2.80

### Patch Changes

- [#173](https://github.com/other-yuka/kyoli-gam/pull/173) [`f5856c6`](https://github.com/other-yuka/kyoli-gam/commit/f5856c6a4d7258ff703f6f50bccb9086e7ce75ee) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh bundled Claude Code version metadata for `@anthropic-ai/claude-code@2.1.202` so kyoli doctor drift checks close cleanly.

- [#175](https://github.com/other-yuka/kyoli-gam/pull/175) [`5d3c7cf`](https://github.com/other-yuka/kyoli-gam/commit/5d3c7cf0cf10b54ed5e426f5c605cd95809941d3) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the bundled Claude Code fingerprint from a live Claude Code 2.1.202 capture.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.80

## 0.2.79

### Patch Changes

- [#170](https://github.com/other-yuka/kyoli-gam/pull/170) [`80eb452`](https://github.com/other-yuka/kyoli-gam/commit/80eb452b69a5c1d89d33363b2e8829b74eb4a72e) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.202`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.79

## 0.2.78

### Patch Changes

- [#164](https://github.com/other-yuka/kyoli-gam/pull/164) [`4e901e8`](https://github.com/other-yuka/kyoli-gam/commit/4e901e81e0660af4266663e31218643e0e68798b) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code bundled fingerprint metadata for `@anthropic-ai/claude-code@2.1.201`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.78

## 0.2.77

### Patch Changes

- [#159](https://github.com/other-yuka/kyoli-gam/pull/159) [`9d309c0`](https://github.com/other-yuka/kyoli-gam/commit/9d309c0cd4c01d50eec10bde296396723ff406c0) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.199`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.77

## 0.2.76

### Patch Changes

- [#154](https://github.com/other-yuka/kyoli-gam/pull/154) [`5316308`](https://github.com/other-yuka/kyoli-gam/commit/5316308e39370da3bdf473615c70c5acfa104b04) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code 2.1.198 Fable availability and adaptive-thinking request shape.

- Updated dependencies [[`5316308`](https://github.com/other-yuka/kyoli-gam/commit/5316308e39370da3bdf473615c70c5acfa104b04)]:
  - opencode-multi-account-core@0.2.76

## 0.2.75

### Patch Changes

- [#149](https://github.com/other-yuka/kyoli-gam/pull/149) [`7c2afdf`](https://github.com/other-yuka/kyoli-gam/commit/7c2afdfaf4f356e66d55e5cd9db254373b16a1ae) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Sonnet 5 metadata across the model registry, Claude Code provider, gateway bridge catalog, adaptive-thinking request handling, and CLI defaults.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.75

## 0.2.74

### Patch Changes

- [#147](https://github.com/other-yuka/kyoli-gam/pull/147) [`bf0eed4`](https://github.com/other-yuka/kyoli-gam/commit/bf0eed4e58ca0c4ccec67c764a1d6d53064bd0fe) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.197`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.74

## 0.2.73

### Patch Changes

- [#144](https://github.com/other-yuka/kyoli-gam/pull/144) [`00a6612`](https://github.com/other-yuka/kyoli-gam/commit/00a66124bb41fc25db517d1f80b91b5435cdb3e9) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.196`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.73

## 0.2.72

### Patch Changes

- [#137](https://github.com/other-yuka/kyoli-gam/pull/137) [`379926a`](https://github.com/other-yuka/kyoli-gam/commit/379926a88cbcca4ea412c7a1f85d9278a019e668) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.195`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.72

## 0.2.71

### Patch Changes

- [#133](https://github.com/other-yuka/kyoli-gam/pull/133) [`5428c4d`](https://github.com/other-yuka/kyoli-gam/commit/5428c4d71c51767b99a8894f56fa0994e0541ec9) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.193`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.71

## 0.2.70

### Patch Changes

- [#130](https://github.com/other-yuka/kyoli-gam/pull/130) [`1d5a5d9`](https://github.com/other-yuka/kyoli-gam/commit/1d5a5d9a1b0392b42e08c05b848885d2bbd34b7d) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code drift compatibility metadata and bundled fingerprints for `@anthropic-ai/claude-code@2.1.191`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.70

## 0.2.69

### Patch Changes

- [#123](https://github.com/other-yuka/kyoli-gam/pull/123) [`61762e1`](https://github.com/other-yuka/kyoli-gam/commit/61762e1f2f076da9997e48289ec4b9d1de08338c) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.187`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.69

## 0.2.68

### Patch Changes

- [#120](https://github.com/other-yuka/kyoli-gam/pull/120) [`602a0f3`](https://github.com/other-yuka/kyoli-gam/commit/602a0f397d7d0d2179cb3c84587bfb23e415ab7d) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.186`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.68

## 0.2.67

### Patch Changes

- [#113](https://github.com/other-yuka/kyoli-gam/pull/113) [`466f6de`](https://github.com/other-yuka/kyoli-gam/commit/466f6de4f6cbcef511618a9b934d0ad2601b97f1) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.185`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.67

## 0.2.66

### Patch Changes

- [#110](https://github.com/other-yuka/kyoli-gam/pull/110) [`3031b0c`](https://github.com/other-yuka/kyoli-gam/commit/3031b0c90580a0e35d6de8f79e18ddabaeab5d77) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.183`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.66

## 0.2.65

### Patch Changes

- [#105](https://github.com/other-yuka/kyoli-gam/pull/105) [`41d11de`](https://github.com/other-yuka/kyoli-gam/commit/41d11de7216af129ca2da5b0c979033a065a976d) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.181`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.65

## 0.2.64

### Patch Changes

- Updated dependencies [[`3d7669a`](https://github.com/other-yuka/kyoli-gam/commit/3d7669ad95da945d24a83d90d62fbfd22ac82430)]:
  - opencode-multi-account-core@0.2.64

## 0.2.63

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.63

## 0.2.62

### Patch Changes

- [#93](https://github.com/other-yuka/kyoli-gam/pull/93) [`6af8050`](https://github.com/other-yuka/kyoli-gam/commit/6af80508876d22b5c263ecf08ae60554ee18e49d) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code 2.1.178 fingerprints, repair native OAuth scanning, and add safer Claude Code billing-claim/cch handling.

- Updated dependencies [[`6af8050`](https://github.com/other-yuka/kyoli-gam/commit/6af80508876d22b5c263ecf08ae60554ee18e49d)]:
  - opencode-multi-account-core@0.2.62

## 0.2.61

### Patch Changes

- [#88](https://github.com/other-yuka/kyoli-gam/pull/88) [`6e86270`](https://github.com/other-yuka/kyoli-gam/commit/6e86270b294610f445e88ed99662f5e0a5da6daa) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh the bundled Claude Code fingerprint to 2.1.177 and install the Claude Code CLI in the scheduled doctor drift workflow.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.61

## 0.2.60

### Patch Changes

- [#85](https://github.com/other-yuka/kyoli-gam/pull/85) [`6a705ba`](https://github.com/other-yuka/kyoli-gam/commit/6a705ba0b1771868fbfec93479c621cf62fa2212) Thanks [@other-yuka](https://github.com/other-yuka)! - Add Claude Code drift safety gates, client-system precedence framing, an obedience doctor check, and suspended Fable handling.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.60

## 0.2.59

### Patch Changes

- [#83](https://github.com/other-yuka/kyoli-gam/pull/83) [`9b99d12`](https://github.com/other-yuka/kyoli-gam/commit/9b99d12d95aa2c3b1cf16da114803167b53161f5) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.177`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.59

## 0.2.58

### Patch Changes

- [#80](https://github.com/other-yuka/kyoli-gam/pull/80) [`caf28c5`](https://github.com/other-yuka/kyoli-gam/commit/caf28c50cb0fc2c2c561a89523e1869f8f222d8c) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.176`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.58

## 0.2.57

### Patch Changes

- [#76](https://github.com/other-yuka/kyoli-gam/pull/76) [`1c2703e`](https://github.com/other-yuka/kyoli-gam/commit/1c2703e9c6561546c818a3992e31a61dd94cc57b) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.175`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.57

## 0.2.56

### Patch Changes

- [#73](https://github.com/other-yuka/kyoli-gam/pull/73) [`e4f67ae`](https://github.com/other-yuka/kyoli-gam/commit/e4f67aeeef805bd1e2e68f9f3c405a4c9d57b13b) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.174`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.56

## 0.2.55

### Patch Changes

- [#70](https://github.com/other-yuka/kyoli-gam/pull/70) [`39c26b5`](https://github.com/other-yuka/kyoli-gam/commit/39c26b5b66ac9e91d18752eb489727fbec5d1284) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh the bundled Claude Code 2.1.173 fingerprint after human-gated template/wire validation and retry hard effort-capability 400s by caching each model's supported effort set.

- Updated dependencies [[`39c26b5`](https://github.com/other-yuka/kyoli-gam/commit/39c26b5b66ac9e91d18752eb489727fbec5d1284)]:
  - opencode-multi-account-core@0.2.55

## 0.2.54

### Patch Changes

- [#68](https://github.com/other-yuka/kyoli-gam/pull/68) [`f45b274`](https://github.com/other-yuka/kyoli-gam/commit/f45b274a6c8554d0177836602aec528de1fd6468) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.173`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.54

## 0.2.53

### Patch Changes

- [#65](https://github.com/other-yuka/kyoli-gam/pull/65) [`eca9ac0`](https://github.com/other-yuka/kyoli-gam/commit/eca9ac003f4c836bef736083e52bc718b3d52e6f) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.172`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.53

## 0.2.52

### Patch Changes

- [#62](https://github.com/other-yuka/kyoli-gam/pull/62) [`577ef60`](https://github.com/other-yuka/kyoli-gam/commit/577ef6081698daee91d8655d37f1d7b564e535fb) Thanks [@other-yuka](https://github.com/other-yuka)! - Add Claude Fable 5 routing guards, aliases, beta tailoring, and wire-model normalization.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.52

## 0.2.51

### Patch Changes

- [#60](https://github.com/other-yuka/kyoli-gam/pull/60) [`f8892e4`](https://github.com/other-yuka/kyoli-gam/commit/f8892e4b79ca562487f67c423447ecf95713dd6a) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.170`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.51

## 0.2.50

### Patch Changes

- [#57](https://github.com/other-yuka/kyoli-gam/pull/57) [`c7a5cf3`](https://github.com/other-yuka/kyoli-gam/commit/c7a5cf3c6188750a04acbfc7292d14db93bb915d) Thanks [@other-yuka](https://github.com/other-yuka)! - Re-bake the bundled Claude Code 2.1.169 fingerprint from the local CLI capture and align doctor drift scrubbing with the baked-template scrubber.

- Updated dependencies [[`c7a5cf3`](https://github.com/other-yuka/kyoli-gam/commit/c7a5cf3c6188750a04acbfc7292d14db93bb915d)]:
  - opencode-multi-account-core@0.2.50

## 0.2.49

### Patch Changes

- [#55](https://github.com/other-yuka/kyoli-gam/pull/55) [`060ed84`](https://github.com/other-yuka/kyoli-gam/commit/060ed844993b4b1422bd26826280e4e0ba451704) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve user message content while refreshing Claude Code fingerprint labels and prompt cache breakpoints.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.49

## 0.2.48

### Patch Changes

- [#53](https://github.com/other-yuka/kyoli-gam/pull/53) [`bc88df9`](https://github.com/other-yuka/kyoli-gam/commit/bc88df98f4fc13be879732330e3dedc919faa109) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.169`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.48

## 0.2.47

### Patch Changes

- [#49](https://github.com/other-yuka/kyoli-gam/pull/49) [`f05cc2a`](https://github.com/other-yuka/kyoli-gam/commit/f05cc2aef558d26d6f7197e0badaf3544cab4215) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.168`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.47

## 0.2.46

### Patch Changes

- [#45](https://github.com/other-yuka/kyoli-gam/pull/45) [`cbdaf8f`](https://github.com/other-yuka/kyoli-gam/commit/cbdaf8f1d4123af680389e9dc77929654c66b7d8) Thanks [@other-yuka](https://github.com/other-yuka)! - Scrub flattened POSIX Claude project slugs from bundled fingerprint templates.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.46

## 0.2.45

### Patch Changes

- [#36](https://github.com/other-yuka/kyoli-gam/pull/36) [`b82767d`](https://github.com/other-yuka/kyoli-gam/commit/b82767d5429c281a6807887f2b990308d5156df7) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.163`.

- [#44](https://github.com/other-yuka/kyoli-gam/pull/44) [`2106248`](https://github.com/other-yuka/kyoli-gam/commit/21062486107a6f1fbf793fd0445fed9ce93a2b9c) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.167`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.45

## 0.2.44

### Patch Changes

- [#32](https://github.com/other-yuka/kyoli-gam/pull/32) [`fe06b54`](https://github.com/other-yuka/kyoli-gam/commit/fe06b54f9a502831fd773c26ed91704f6bdbe1b1) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code static drift compatibility metadata for `@anthropic-ai/claude-code@2.1.162`.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.44

## 0.2.43

### Patch Changes

- [#27](https://github.com/other-yuka/kyoli-gam/pull/27) [`dda6480`](https://github.com/other-yuka/kyoli-gam/commit/dda6480fd0152255d9fa7aee433f3ee43be1e47a) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh bundled Claude Code drift metadata to 2.1.161 and keep SDK drift checks scoped to SDK metadata.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.43

## 0.2.42

### Patch Changes

- [#19](https://github.com/other-yuka/kyoli-gam/pull/19) [`8d53d97`](https://github.com/other-yuka/kyoli-gam/commit/8d53d97091a08cd63346aa0b9911dfd6abd11ac1) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Code compatibility metadata for `@anthropic-ai/claude-code@2.1.159` after local binary, template, wire, and native contract validation.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.42

## 0.2.41

### Patch Changes

- [#15](https://github.com/other-yuka/kyoli-gam/pull/15) [`2a543a3`](https://github.com/other-yuka/kyoli-gam/commit/2a543a38ce5c58aa94bb32b6e0f2f2ea018f0cfe) Thanks [@other-yuka](https://github.com/other-yuka)! - Map OpenCode Anthropic thinking budgets into Claude Code output effort so variant-selected reasoning levels are preserved.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.41

## 0.2.40

### Patch Changes

- [#13](https://github.com/other-yuka/kyoli-gam/pull/13) [`e0c313f`](https://github.com/other-yuka/kyoli-gam/commit/e0c313fed513b1a93db2030ad1ac309ddd2be563) Thanks [@other-yuka](https://github.com/other-yuka)! - Pass through client Claude Code output effort when provided instead of always forcing high, with environment overrides for pinned effort values.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.40

## 0.2.39

### Patch Changes

- [#11](https://github.com/other-yuka/kyoli-gam/pull/11) [`d8a26bc`](https://github.com/other-yuka/kyoli-gam/commit/d8a26bc2614ec2c02cef97fb1aa548ef0d865f21) Thanks [@other-yuka](https://github.com/other-yuka)! - Update the bundled Claude Code compatibility fingerprint and max tested range to 2.1.158, and prevent stale live fingerprint caches from shadowing newer bundled templates.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.39

## 0.2.38

### Patch Changes

- [#7](https://github.com/other-yuka/kyoli-gam/pull/7) [`d223c65`](https://github.com/other-yuka/kyoli-gam/commit/d223c6568492015d2d65d53a4993a08db7a3e822) Thanks [@other-yuka](https://github.com/other-yuka)! - Update the bundled Claude Code compatibility fingerprint and max tested range to 2.1.156.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.38

## 0.2.37

### Patch Changes

- [#73](https://github.com/other-yuka/kyoli-gam/pull/73) [`52dfe67`](https://github.com/other-yuka/kyoli-gam/commit/52dfe6747cb6e7deae4b5ce4c6c118c65428b27a) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the tested Claude Code compatibility range to 2.1.150.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.37

## 0.2.36

### Patch Changes

- [#61](https://github.com/other-yuka/kyoli-gam/pull/61) [`042aa6a`](https://github.com/other-yuka/kyoli-gam/commit/042aa6af810b4c95d9502ec772a0c7f892e923a2) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the tested Claude Code compatibility range to 2.1.142.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.36

## 0.2.35

### Patch Changes

- [#59](https://github.com/other-yuka/kyoli-gam/pull/59) [`d747b4f`](https://github.com/other-yuka/kyoli-gam/commit/d747b4f5a8afca3a7c69fa9bd484f0d2f79502c5) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the tested Claude Code compatibility range to 2.1.141.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.35

## 0.2.34

### Patch Changes

- [#56](https://github.com/other-yuka/kyoli-gam/pull/56) [`3f13a1e`](https://github.com/other-yuka/kyoli-gam/commit/3f13a1ef48648153b52ba6b546fcae03dc94dc59) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the tested Claude Code compatibility range to 2.1.139.

- [#58](https://github.com/other-yuka/kyoli-gam/pull/58) [`7813918`](https://github.com/other-yuka/kyoli-gam/commit/7813918b8153bbc58db7f47e96c7888a2dec5111) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the tested Claude Code compatibility range to 2.1.140.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.34

## 0.2.33

### Patch Changes

- Improve OAuth account pool operations and release packaging.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.33

## 0.2.32

### Patch Changes

- [#52](https://github.com/other-yuka/kyoli-gam/pull/52) [`8df0529`](https://github.com/other-yuka/kyoli-gam/commit/8df05291a23489638402736041aaedbc5993f25e) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the supported Claude Code compatibility range to 2.1.138.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.32

## 0.2.31

### Patch Changes

- [#50](https://github.com/other-yuka/kyoli-gam/pull/50) [`f48556b`](https://github.com/other-yuka/kyoli-gam/commit/f48556ba867a21593245e617102b159737a55605) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the supported Claude Code compatibility range to 2.1.137.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.31

## 0.2.30

### Patch Changes

- [`0ac7e3d`](https://github.com/other-yuka/kyoli-gam/commit/0ac7e3dc2e9486b3b2dd5c8fffca8a64196e87c5) Thanks [@other-yuka](https://github.com/other-yuka)! - Update the supported Claude Code compatibility range to 2.1.128.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.30

## 0.2.29

### Patch Changes

- [#37](https://github.com/other-yuka/kyoli-gam/pull/37) [`ff6b401`](https://github.com/other-yuka/kyoli-gam/commit/ff6b401f8ed86e104cbf14702620818c150d2678) Thanks [@github-actions](https://github.com/apps/github-actions)! - Update the supported Claude Code compatibility range to 2.1.126.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.29

## 0.2.28

### Patch Changes

- Harden Anthropic tool name masking against stale masked history, tool choice re-entry, and masked-name collisions.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.28

## 0.2.27

### Patch Changes

- Retry provider-rejected assistant prefill requests, strengthen authorize probe state generation, and refresh the bundled Claude Code 2.1.122 fingerprint.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.27

## 0.2.26

### Patch Changes

- [`75857f5`](https://github.com/other-yuka/kyoli-gam/commit/75857f5e8649d1be685260888a3af6979cc86d5a) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh the bundled Claude Code fingerprint template for Claude Code 2.1.121.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.26

## 0.2.25

### Patch Changes

- [`d83c36e`](https://github.com/other-yuka/kyoli-gam/commit/d83c36ed84e9dbf6a752d1aad1215232a5822851) Thanks [@other-yuka](https://github.com/other-yuka)! - Add the headless Claude Code authorize probe, wire the drift-watch fallback flow, and share the probe contract across fetch and browser implementations.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.25

## 0.2.24

### Patch Changes

- [`47e4aed`](https://github.com/other-yuka/kyoli-gam/commit/47e4aed8df3662724244070160ec128ec7d62412) Thanks [@other-yuka](https://github.com/other-yuka)! - Align Anthropic outbound request wire shape and tests with the current upstream parity defaults so releases preserve compatibility with the latest request format changes.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.24

## 0.2.23

### Patch Changes

- [`9abd84b`](https://github.com/other-yuka/kyoli-gam/commit/9abd84bb863e6f159d2e23a1ccb177d281799051) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve empty tool results, reject dangling tool calls before upstream fetches, and align sticky and beta request handling with the current Anthropic runtime flow.

- Updated dependencies [[`9abd84b`](https://github.com/other-yuka/kyoli-gam/commit/9abd84bb863e6f159d2e23a1ccb177d281799051)]:
  - opencode-multi-account-core@0.2.23

## 0.2.22

### Patch Changes

- Invalidate stale fingerprint cache entries when bundled or installed Claude versions change, and tighten Anthropic fingerprint/auth maintenance flows.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.22

## 0.2.21

### Patch Changes

- [`f54e9ec`](https://github.com/other-yuka/kyoli-gam/commit/f54e9ec7c373501264f4a269c834b8948114d571) Thanks [@other-yuka](https://github.com/other-yuka)! - Avoid removing accounts immediately on refresh failures and tighten refresh failure classification.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.21

## 0.2.20

### Patch Changes

- [`8e176f2`](https://github.com/other-yuka/kyoli-gam/commit/8e176f2d2b5c3845ab9fc04cb8178bb993f02c69) Thanks [@other-yuka](https://github.com/other-yuka)! - Remove the leaked provider model observer hook from the runtime package.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.20

## 0.2.19

### Patch Changes

- [`cda2e49`](https://github.com/other-yuka/kyoli-gam/commit/cda2e490645c2a5997d315a4859d5ddb2d5bbb39) Thanks [@other-yuka](https://github.com/other-yuka)! - Use provider model capabilities for Anthropic request shaping and tighten request normalization.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.19

## 0.2.18

### Patch Changes

- [`39e5c2d`](https://github.com/other-yuka/kyoli-gam/commit/39e5c2dd41e081abc583b2c2768bb9ae8623c63c) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebuild the Anthropic tool mapping flow to restore request-scoped custom tool masking and response reverse mapping.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.18

## 0.2.17

### Patch Changes

- [`12dd9ea`](https://github.com/other-yuka/kyoli-gam/commit/12dd9ea577529a73cda1eb7711de35408b7340a3) Thanks [@other-yuka](https://github.com/other-yuka)! - Refactor fingerprint maintenance scripts to share the bundled fallback loader.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.17

## 0.2.16

### Patch Changes

- [`21547a8`](https://github.com/other-yuka/kyoli-gam/commit/21547a8b367fbcb6b2885a2705e5dc062988884b) Thanks [@other-yuka](https://github.com/other-yuka)! - Stabilize Anthropic multi-account request fingerprinting, pacing, and CI coverage.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.16

## 0.2.15

### Patch Changes

- Release the Anthropic OAuth compatibility updates, including the fixed base URL, first-message-seeded tool masking for undocumented flat tools, and outbound tool observation for diagnostics.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.15

## 0.2.14

### Patch Changes

- [`1d23edb`](https://github.com/other-yuka/kyoli-gam/commit/1d23edb8637e9ff63d4f271aa05e67f971a28244) Thanks [@other-yuka](https://github.com/other-yuka)! - Remove shared plugin state that caused load-order collisions across multi-auth providers.

  Provider configs and claims are now isolated by filename, account-manager dependencies are injected per provider, and the Anthropic OAuth flow no longer temporarily overwrites the global fetch handler during login.

- Updated dependencies [[`1d23edb`](https://github.com/other-yuka/kyoli-gam/commit/1d23edb8637e9ff63d4f271aa05e67f971a28244)]:
  - opencode-multi-account-core@0.2.14

## 0.2.13

### Patch Changes

- [`e6417f9`](https://github.com/other-yuka/kyoli-gam/commit/e6417f993f679a7d9824891de526caf99c235cbc) Thanks [@other-yuka](https://github.com/other-yuka)! - Refine Anthropic prompt transformation to preserve core injected identity while relocating non-core system guidance into the first user message.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.13

## 0.2.12

### Patch Changes

- [`4980f98`](https://github.com/other-yuka/kyoli-gam/commit/4980f98dc77ccad41b94c776f9de645fc12f789c) Thanks [@other-yuka](https://github.com/other-yuka)! - fix: eliminate global ACCOUNTS_FILENAME singleton to prevent cross-plugin file collision

  When two plugins shared the same `multi-account-core` module instance (e.g. both installed from npm), the last plugin to load would overwrite the global `ACCOUNTS_FILENAME`, causing one plugin to read the other's account storage file. This resulted in 401 errors because tokens from one provider were sent to the other provider's API.

  `AccountStore` now accepts a `filename` parameter via constructor injection, and each plugin subclass passes its own filename. The global `setAccountsFilename` is deprecated.

- Updated dependencies [[`4980f98`](https://github.com/other-yuka/kyoli-gam/commit/4980f98dc77ccad41b94c776f9de645fc12f789c)]:
  - opencode-multi-account-core@0.2.12

## 0.2.11

### Patch Changes

- Updated dependencies [[`72c4692`](https://github.com/other-yuka/kyoli-gam/commit/72c469275ee402e4e977ee0784a0c222cb8c44b5)]:
  - opencode-multi-account-core@0.2.11

## 0.2.10

### Patch Changes

- [`f98f557`](https://github.com/other-yuka/kyoli-gam/commit/f98f5577645c6182d028738ce1d0fc62785c6ecb) Thanks [@other-yuka](https://github.com/other-yuka)! - Fix serve and web provider loading by eagerly initializing Anthropic auth state and using ESM-safe proper-lockfile imports.

- Updated dependencies [[`f98f557`](https://github.com/other-yuka/kyoli-gam/commit/f98f5577645c6182d028738ce1d0fc62785c6ecb)]:
  - opencode-multi-account-core@0.2.10

## 0.2.9

### Patch Changes

- [`c95506b`](https://github.com/other-yuka/kyoli-gam/commit/c95506b7af2ca6b58790d735b9da685a4a96c5dc) Thanks [@other-yuka](https://github.com/other-yuka)! - Add model-aware Anthropic beta handling, including Claude 4.6 effort headers and long-context fallback retries.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.9

## 0.2.8

### Patch Changes

- ec78b60: fix: switch build toolchain from esbuild to tsup for proper CJS interop

  esbuild was converting `import lockfile from 'proper-lockfile'` to `import * as lockfile` in the published dist, causing `lockfile.lock is not a function` at runtime. tsup handles CJS-to-ESM interop correctly.

- Updated dependencies [ec78b60]
  - opencode-multi-account-core@0.2.8

## 0.2.7

### Patch Changes

- Revert the anthropic oauth alignment change so the published packages match the restored stable behavior.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.7

## 0.2.6

### Patch Changes

- [`508d0a7`](https://github.com/other-yuka/kyoli-gam/commit/508d0a705efcfbd5d9ec1a930d23edacdead3421) Thanks [@other-yuka](https://github.com/other-yuka)! - Add missing beta flags, move billing header to HTTP transport, add env var overrides for OAuth params, and unify token endpoint source

- Updated dependencies [[`508d0a7`](https://github.com/other-yuka/kyoli-gam/commit/508d0a705efcfbd5d9ec1a930d23edacdead3421)]:
  - opencode-multi-account-core@0.2.6

## 0.2.5

### Patch Changes

- [`49305d2`](https://github.com/other-yuka/kyoli-gam/commit/49305d26a65b27943953d69a2c3bf3efbee03382) Thanks [@other-yuka](https://github.com/other-yuka)! - Fix Anthropic multi-auth token refresh handling by proxying token endpoint requests through an external Node process, preserving token lifecycle updates for permanent failures and refresh token rotation. This works around Bun request header behavior documented in oven-sh/bun#17012.

- Updated dependencies [[`49305d2`](https://github.com/other-yuka/kyoli-gam/commit/49305d26a65b27943953d69a2c3bf3efbee03382)]:
  - opencode-multi-account-core@0.2.5

## 0.2.4

### Patch Changes

- [`b4eff3d`](https://github.com/other-yuka/kyoli-gam/commit/b4eff3d144199995a51764bf2549adbce94fb6b1) Thanks [@other-yuka](https://github.com/other-yuka)! - - Complete pi.ai auth flow internally and clean up revoked accounts
  - Refactor executor retry logic: convert outer loop to bounded `for`, centralize response status dispatch, extract 5xx server retry helper, and fix 401 fresh-retry bug where non-401 responses bypassed normal status handling
- Updated dependencies [[`b4eff3d`](https://github.com/other-yuka/kyoli-gam/commit/b4eff3d144199995a51764bf2549adbce94fb6b1)]:
  - opencode-multi-account-core@0.2.4

## 0.2.3

### Patch Changes

- [`6823b0a`](https://github.com/other-yuka/kyoli-gam/commit/6823b0afb730b210937862665f0bdcf25942dce3) Thanks [@other-yuka](https://github.com/other-yuka)! - Always show usage window reset time in status tool regardless of utilization level, and propagate AbortError instead of misclassifying it as a network error in executor

- Updated dependencies [[`6823b0a`](https://github.com/other-yuka/kyoli-gam/commit/6823b0afb730b210937862665f0bdcf25942dce3)]:
  - opencode-multi-account-core@0.2.3

## 0.2.2

### Patch Changes

- Fix quota status reporting so accounts with refreshed usage (for example, current session back to 0%) are no longer shown as rate-limited from stale reset timestamps.

  Also sync `rateLimitResetAt` with cached usage updates to avoid stale lock state after quota checks.

- Updated dependencies []:
  - opencode-multi-account-core@0.2.2

## 0.2.1

### Patch Changes

- Add Changesets-based release automation with automated versioning, CHANGELOG generation, and npm publishing

- Updated dependencies []:
  - opencode-multi-account-core@0.2.1
