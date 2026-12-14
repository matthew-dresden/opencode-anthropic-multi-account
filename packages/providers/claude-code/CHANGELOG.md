# @kyoli-gam/provider-claude-code

## 0.0.136

### Patch Changes

- [#104](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/104) [`9c13b42`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9c13b42e87f54153eae979bf73fce1d049bba5fc) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: the opencode and codex smoke children started by the `kyoli` CLI are always reaped with their whole process group (B-W7-151 follow-up).
  
  `kyoli doctor opencode --run` and `kyoli doctor codex --e2e` (`--opencode`, `--codex-cli`, `--codex-cli-tools`) each had a private copy of an `execFileWithTimeout` that, on a timeout, sent SIGTERM (then SIGKILL after one second) to the direct child only and rejected without waiting for it to exit. A descendant the child left behind, or one that ignored SIGTERM, survived forever, and after a clean or non-zero exit any descendant survived as well. The two copies are replaced by one shared `execFileWithTimeout` (`packages/cli/src/exec-file.ts`) built on the claude capture engine from the earlier B-W7-151 fix: the child runs in its own process group (POSIX), the call settles only after the child has exited, and the group is ended on every path (timeout: SIGTERM then SIGKILL after the bounded grace, with stragglers SIGKILLed as soon as the child exits; clean or non-zero exit: leftovers SIGKILLed immediately; parent exit or SIGINT, SIGTERM or SIGHUP: every live group SIGKILLed immediately). `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (default 2000) now also bounds the SIGTERM-to-SIGKILL grace for these smoke children; before, the grace was a fixed one second. The messages and output handling callers rely on are unchanged for the paths that existed before: `Command timed out after <N>ms: ...`, `Command failed with code N|signal X: ...`, the spawn-error message, the complete untruncated stdout and stderr on timeout and non-zero-exit rejections, and the `Database migration complete` retry.
  
  One new failure mode: a set-but-malformed `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (anything other than a non-negative integer of at most 2147483647 milliseconds, including an empty string) now makes the smoke checks fail before any child is spawned, with an `ExecFileError` whose message names the variable and whose `cause` is the engine's typed error (empty stdout and stderr). Any other engine failure (a spawn failure, a failed termination) is surfaced the same way, and a failed termination can settle before the child has exited.
  
  To serve both callers the engine gained an opt-in `output: "full"` mode (stdout piped, both streams returned complete); the default stays stdout ignored with a 4000-character stderr tail, so the claude capture sites behave as before. The engine is exported as the new `@kyoli-gam/provider-claude-code/capture-child` subpath. Captured output is now decoded by the stream, so a multi-byte character split across two chunks is no longer corrupted.
  
  Not covered: a parent killed with SIGKILL cannot run any cleanup, so its smoke child is not reaped in that case; the Windows path (`taskkill /T /F`) is not exercised by the automated tests; the `execFileSync` probes in `oauth-browser.ts` and the CLI entry point are separate and unchanged.

- [#91](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/91) [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - The typecheck plane now covers tests repo-wide (B-W7-152): every package's tsconfig include covers `tests/**/*` alongside `src/**/*`, so a type-invalid test file fails `turbo run typecheck` the same way src does — the B-W7-114 bug class (type-broken tests passing CI) is structurally closed.
  
  The gate surfaced 166 pre-existing test type errors; all fixed with minimal behavior-preserving type fixes. The recurring classes: optional-but-always-implemented manager interface methods (`markSuccessAtRevision?` et al.) called directly in tests now carry honest non-null assertions; stale `ReturnType<typeof vi.spyOn<console, "log">>` annotations became `MockInstance<typeof console.log>`; mock objects missing interface members (e.g. `markSuccess` on the codex executor mock) gained the missing `vi.fn()` members; StoredAccount/ManagedAccount fixtures gained their now-required fields; implicit-any callback params got real annotations; the anthropic package's tsconfig adds `allowJs` so tests importing `scripts/*.mjs` helpers typecheck against the implementations' inferred exports; the gateway tsconfig gains the `@kyoli-gam/provider-codex-chatgpt` source path mapping its tests already import through; two src type declarations were corrected without behavior change — the claude-code `CliVersionProbe` test-hook type narrowed to the single call shape the implementation actually invokes (`packages/providers/claude-code/src/cli-version.ts`, type alias only, runtime unchanged), and the cli usage-refresh error logger's provider param widened to the honest `provider: string` label the formatter actually prints (`packages/cli/src/usage-refresh-logging.ts`, declaration only — core's `ProviderId` events remain assignable; nothing changes at runtime).

- [#90](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/90) [`db0360e`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/db0360eacb7774848b4642fd9d3df758f665d709) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - the claude-code 5xx fallback swap announces on the error channel naming the status - the B-W7-82 sibling parity.

- [#107](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/107) [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - Fix: key text is scrubbed from error text, log entries, request-audit rows and the named client-facing error paths, and a malformed key is refused as a set at load and on write.
  
  On Node 22 the host's own `Headers.set` / `fetch` error embeds the offending header value when it contains a newline, CR or NUL, and the old scrubber (`sanitizeError` in the anthropic plugin) stopped at the first whitespace, so the tail of a multi-line key reached thrown errors, logs, the gateway request log and persisted failure messages. (Checked with Node 22.23.2 and Bun 1.4.5: the Node errors include the value, the Bun errors do not.) One scrubber, `redact.ts` in `opencode-multi-account-core`, replaces it: error text goes through `errorMessage()`, the `client.app.log` entries through `redactValue()`, both request-log stores and the persisted `lastFailureMessage` scrub what they store, and `Authorization: Bearer` values are built by `bearerAuthorization()`. Registered access and refresh tokens, `Bearer <token>` values, `sk-ant-` tokens and signed JWTs are replaced; a string under 8 characters is not registered and a secret in another form is not recognised. Client-facing error text is scrubbed at several sites (the multi-account-core README, "Key material", lists them and says its list is not exhaustive); streamed upstream bodies and the codex-chatgpt chat-completions error objects (`createChatCompletionError`) are known not to be scrubbed. `sanitizeError` is deleted: it was a module-level function in the anthropic plugin's `shared/error-utils.ts` and was not exported from the package entry (which exports only the plugin and the default definition).
  
  A token with a control character, whitespace, a non-ASCII character or more than 16384 characters is now refused as a set. Loading the accounts file throws `CorruptStorageError` with the new reason `key-material` (its `cause` is a `KeyMaterialError`; the refused file is left in place and no backup copy is written). Reading the `@kyoli-gam/core` SQLite account table, creating or updating an account in either `@kyoli-gam/core` store, writing the accounts file, and `bearerAuthorization()` throw `KeyMaterialError` directly. New failure modes: a store that already holds such a token now fails to load (the accounts file, the SQLite table) until the token is fixed, and the create, update and write paths and `bearerAuthorization()` now throw for such a token. The `assertKeyShapes` refusals (the load and write checks) name the source, the zero-based index, the field and the reason class (at most 10 entries, then "and N more") with no key text; the `bearerAuthorization()` error names the source and the reason class (no index, no field list).
  
  The scrubber's registry follows the credential lifecycle: an accounts file and an account row declare the tokens they hold, a rotated-out or removed token is released, and a value held by two owners is reference counted. Registering is not refused for capacity. If the registry bound (4096 strings or 1 MiB) is reached, the credential that does not fit is pending (it is not matched by the scrubber on its own until capacity frees; a form it shares with a registered credential is matched), logging replaces the string and object fields outside a short allowlist with `[REDACTED]` (in request-log rows that includes `model`, `accountId`, `sessionKey` and `message`), and one `registry-saturated` event is emitted per episode. A live credential is not evicted to make room (the exception: the oldest in-flight entries beyond 8 per call-site label are dropped).
  
  The gateway's session-affinity fallback key changes from `fallback:<last 12 characters of the Authorization header>:<model>` to `fallback:<first 16 hex characters of the SHA-256 of the header>:<model>`, so the key holds a hash of the header and not the header text. Sticky sessions persisted under the old format are orphaned once (affinity re-forms on the next request; the old `sticky_sessions` rows stay until the purge, delete or clear admin endpoints remove them), and `request_logs` rows written before this change keep the old suffix until `POST /admin/request-logs/clear`. A gateway client key must be high-entropy, because the fingerprint is an unsalted, truncated hash.
  
  Public API: additive. `opencode-multi-account-core` exports the `redact` module (scrubber, registry, `KeyMaterialError`, the constants) and `accountKeyEntries`, and `@kyoli-gam/core` re-exports seven of those names. The `CorruptStorageReason` union gains `"key-material"`: that is an additive change to the type, but a consumer that switches exhaustively on it needs a new case. No package-entry export is removed. The exported `CorruptStorageError` constructor options gain an optional `detail` field (additive); no other exported signature changed (`sanitizeError`, above, was not an export).
  
  Not covered: values under 8 characters, unsigned JWTs and secrets in other shapes; the call-site scanner (`tests/callsite-routing.test.ts`) checks the call-site shapes it can see and lists the evasions it does not catch.
- Updated dependencies [[`bcdd3de`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/bcdd3dea909210a45500b667f613818794f8477e), [`9d748f7`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9d748f771715e94e11e50a78a21abfceaab22c68), [`1553812`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/15538123f68f5178e9f675faaff92202d2bc80d8), [`a20fffa`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/a20fffa6d0a9de0d155a2b49b0b81b6cfacc06c2), [`113d3e0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/113d3e04fcce0913a6a32e6031509df9d7cc3b8e), [`c168f93`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/c168f93e983865d2fe033cd844483650119de4b4), [`ed18b02`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/ed18b02f95efba6fec67297b781fefea48c5ae66), [`6b7b4c6`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/6b7b4c6e3e2eb9960141b683f3f6bc1b40bf9ff8), [`3b5a848`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/3b5a84832c08468073000bf547fb480f80ac5e0a), [`9c13b42`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/9c13b42e87f54153eae979bf73fce1d049bba5fc), [`29cad06`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/29cad0672f034a5bc9f00249e885013c4f4d4a65), [`68842f0`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/68842f01f746fa03dd48297e1df8da496e9985d2), [`297652a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/297652a622bba5351bd1bfb29a25cb5b9638b140)]:
  - @kyoli-gam/core@0.0.134
  - opencode-multi-account-core@0.3.68

## 0.0.135

### Patch Changes

- [#77](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/77) [`b42bec7`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/b42bec7866cb47f3cd73753852a7f6bdcad35b60) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - the WSL probe's unreadable osrelease is no longer conflated with not-WSL, and probe failures, all-probes-failed demotion, and oauth-config cache read/write failures surface typed (B-W7-134, B-W7-135 + duplicated sites).
- Updated dependencies [[`fc15f0a`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/fc15f0a3e05acc02b6f6b0f1c91e7f09657e39f7)]:
  - opencode-multi-account-core@0.3.67
  - @kyoli-gam/core@0.0.133

## 0.0.134

### Patch Changes

- [#71](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/71) [`1547a2d`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/1547a2d9476f0b073621fcfd37b13be0613d1c85) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - the fingerprint-capture-env source-text test became a behavioral teardown assertion (B-W7-116)

- [#79](https://github.com/matthew-dresden/opencode-anthropic-multi-account/pull/79) [`a29ebbb`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/a29ebbb5d26b2ca89d21833c0f7ff3e4c0bdad83) Thanks [@matthewdresden-opencode-mcp](https://github.com/apps/matthewdresden-opencode-mcp)! - unreadable bodies, non-JSON remap skips, malformed SSE lines, garbage numeric env, and unparseable clamp/stamp inputs all surface typed warnings instead of silently degrading (B-W7-133, B-W7-136, B-W7-137).
- Updated dependencies [[`57176d2`](https://github.com/matthew-dresden/opencode-anthropic-multi-account/commit/57176d2678b024e286a86c79681d81804a09af36)]:
  - opencode-multi-account-core@0.3.66
  - @kyoli-gam/core@0.0.132

## 0.0.133

### Patch Changes

- [`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f) Thanks [@matthewdresden-opencode-mcp[bot]](https://github.com/matthewdresden-opencode-mcp%5Bbot%5D)! - Test plane: the type-invalid account-status fixture is corrected (B-W7-114) and the model-catalog 5xx-to-fallback path is pinned by test (B-W7-117 residual).
- Updated dependencies [[`9abae82`](https://github.com/other-yuka/kyoli-gam/commit/9abae829a2b27eafea7f6692073b2514d541f67f)]:
  - @kyoli-gam/core@0.0.131
  - opencode-multi-account-core@0.3.65

## 0.0.132

### Patch Changes

- Updated dependencies [[`9851ff1`](https://github.com/other-yuka/kyoli-gam/commit/9851ff1cf435221ed077682e36a6e35b2eea0196)]:
  - opencode-multi-account-core@0.3.64
  - @kyoli-gam/core@0.0.130

## 0.0.131

### Patch Changes

- Updated dependencies [[`846be77`](https://github.com/other-yuka/kyoli-gam/commit/846be77f4fd4622545c382febc27f88da15bf006)]:
  - opencode-multi-account-core@0.3.63
  - @kyoli-gam/core@0.0.129

## 0.0.130

### Patch Changes

- Updated dependencies [[`83432b3`](https://github.com/other-yuka/kyoli-gam/commit/83432b3ffcfd7442582ddfb10ec8fe1fe9a85194)]:
  - @kyoli-gam/core@0.0.128
  - opencode-multi-account-core@0.3.62

## 0.0.129

### Patch Changes

- Updated dependencies [[`2455330`](https://github.com/other-yuka/kyoli-gam/commit/2455330fdb4fd1e438ad0c7c7b066772cefcdefc)]:
  - opencode-multi-account-core@0.3.61
  - @kyoli-gam/core@0.0.127

## 0.0.128

### Patch Changes

- Updated dependencies [[`9581d0f`](https://github.com/other-yuka/kyoli-gam/commit/9581d0fc7922f4881f0102674f868c957adaf1b1), [`a023c76`](https://github.com/other-yuka/kyoli-gam/commit/a023c7605a9ee48ef917eb9245109fd65dc211ea)]:
  - @kyoli-gam/core@0.0.126
  - opencode-multi-account-core@0.3.60

## 0.0.127

### Patch Changes

- Updated dependencies [[`d516f72`](https://github.com/other-yuka/kyoli-gam/commit/d516f7267bf4dbdc342a4a3e5789075cc05518d0)]:
  - opencode-multi-account-core@0.3.59
  - @kyoli-gam/core@0.0.125

## 0.0.126

### Patch Changes

- Updated dependencies [[`6fe51c8`](https://github.com/other-yuka/kyoli-gam/commit/6fe51c8a55b2d797e2432b9fa53b529cb410bd0d)]:
  - opencode-multi-account-core@0.3.58
  - @kyoli-gam/core@0.0.124

## 0.0.125

### Patch Changes

- Updated dependencies [[`f327938`](https://github.com/other-yuka/kyoli-gam/commit/f3279383f8839c40841d94cd01e18b7229a49c6c)]:
  - opencode-multi-account-core@0.3.57
  - @kyoli-gam/core@0.0.123

## 0.0.124

### Patch Changes

- Updated dependencies [[`6cf822d`](https://github.com/other-yuka/kyoli-gam/commit/6cf822dff3c7f0b0d56e1a82f17199015ce4405c)]:
  - opencode-multi-account-core@0.3.56
  - @kyoli-gam/core@0.0.122

## 0.0.123

### Patch Changes

- Updated dependencies [[`d691b43`](https://github.com/other-yuka/kyoli-gam/commit/d691b4314554694b3c109de7f79e521f8fdfae92)]:
  - @kyoli-gam/core@0.0.121
  - opencode-multi-account-core@0.3.55

## 0.0.122

### Patch Changes

- Updated dependencies [[`0bea164`](https://github.com/other-yuka/kyoli-gam/commit/0bea164063fec4ea46dca01e9b5f0ccd1ead24ce)]:
  - opencode-multi-account-core@0.3.54
  - @kyoli-gam/core@0.0.120

## 0.0.121

### Patch Changes

- Updated dependencies [[`c0a73e7`](https://github.com/other-yuka/kyoli-gam/commit/c0a73e71c8601d21ca8043d2cec863e3f209e474), [`b2e0bf2`](https://github.com/other-yuka/kyoli-gam/commit/b2e0bf260d98635490b2e46d88b2d218705eb47c)]:
  - opencode-multi-account-core@0.3.53
  - @kyoli-gam/core@0.0.119

## 0.0.120

### Patch Changes

- Updated dependencies [[`4fd9734`](https://github.com/other-yuka/kyoli-gam/commit/4fd973429f5674756c9303a8b76ee561825392a2), [`a366669`](https://github.com/other-yuka/kyoli-gam/commit/a366669eb791d79d46940fdf1c3fcd45f1202f63)]:
  - opencode-multi-account-core@0.3.52
  - @kyoli-gam/core@0.0.118

## 0.0.119

### Patch Changes

- Updated dependencies [[`df13a0c`](https://github.com/other-yuka/kyoli-gam/commit/df13a0c32c9de87f16baabc6c38dbd56a7e063c3)]:
  - @kyoli-gam/core@0.0.117
  - opencode-multi-account-core@0.3.51

## 0.0.118

### Patch Changes

- Updated dependencies [[`37e2c50`](https://github.com/other-yuka/kyoli-gam/commit/37e2c508ba2f9b02f55b047c2d7cec5e29c462b8)]:
  - @kyoli-gam/core@0.0.116
  - opencode-multi-account-core@0.3.50

## 0.0.117

### Patch Changes

- Updated dependencies [[`bc1b54a`](https://github.com/other-yuka/kyoli-gam/commit/bc1b54ad09ed244140d27210bab98e19a2df3bf3), [`ed6644b`](https://github.com/other-yuka/kyoli-gam/commit/ed6644bd3b9586ce9a3e29f8cef37263d5b3af53)]:
  - opencode-multi-account-core@0.3.49
  - @kyoli-gam/core@0.0.115

## 0.0.116

### Patch Changes

- Updated dependencies [[`d11e7ac`](https://github.com/other-yuka/kyoli-gam/commit/d11e7ac666ead8ae9be243fd696c54ba5445b8fd)]:
  - @kyoli-gam/core@0.0.114
  - opencode-multi-account-core@0.3.48

## 0.0.115

### Patch Changes

- Updated dependencies [[`2c57d58`](https://github.com/other-yuka/kyoli-gam/commit/2c57d582b76e6b4aa31ef10d97371310fe6e6a39)]:
  - opencode-multi-account-core@0.3.47
  - @kyoli-gam/core@0.0.113

## 0.0.114

### Patch Changes

- Updated dependencies [[`83ce963`](https://github.com/other-yuka/kyoli-gam/commit/83ce963fd4072471a7672453c32752bf6a639636)]:
  - opencode-multi-account-core@0.3.46
  - @kyoli-gam/core@0.0.112

## 0.0.113

### Patch Changes

- Updated dependencies [[`c9d7c39`](https://github.com/other-yuka/kyoli-gam/commit/c9d7c3971e0a3da4030930a2779b4f2e153f0ba9)]:
  - @kyoli-gam/core@0.0.111
  - opencode-multi-account-core@0.3.45

## 0.0.112

### Patch Changes

- Updated dependencies [[`f7354a4`](https://github.com/other-yuka/kyoli-gam/commit/f7354a4b95bbfb0d5fb38e4311f0b186484a7618), [`f181f13`](https://github.com/other-yuka/kyoli-gam/commit/f181f132db5afc98379df95bf290bc361d86531e)]:
  - @kyoli-gam/core@0.0.110
  - opencode-multi-account-core@0.3.44

## 0.0.111

### Patch Changes

- Updated dependencies [[`314c630`](https://github.com/other-yuka/kyoli-gam/commit/314c63000499b4e39831cc6fed833ca661a95996)]:
  - opencode-multi-account-core@0.3.43
  - @kyoli-gam/core@0.0.109

## 0.0.110

### Patch Changes

- Updated dependencies [[`508be3b`](https://github.com/other-yuka/kyoli-gam/commit/508be3b4cceb686e0b0e046c2490ae3cab7a2b8e)]:
  - @kyoli-gam/core@0.0.108
  - opencode-multi-account-core@0.3.42

## 0.0.109

### Patch Changes

- Updated dependencies [[`2c897e3`](https://github.com/other-yuka/kyoli-gam/commit/2c897e3fb7bf063f95af04869053053b131cf449), [`10fc89a`](https://github.com/other-yuka/kyoli-gam/commit/10fc89a2baa953a0f2fb31d9db84f15ee7a7c8f3)]:
  - opencode-multi-account-core@0.3.41
  - @kyoli-gam/core@0.0.107

## 0.0.108

### Patch Changes

- Updated dependencies [[`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807), [`b674f05`](https://github.com/other-yuka/kyoli-gam/commit/b674f057f8fb4a77b571bd269545763709de3807)]:
  - opencode-multi-account-core@0.3.40
  - @kyoli-gam/core@0.0.106

## 0.0.107

### Patch Changes

- Updated dependencies [[`456ca46`](https://github.com/other-yuka/kyoli-gam/commit/456ca467f8523beccccc528551376093ee1ae9fe)]:
  - opencode-multi-account-core@0.3.39
  - @kyoli-gam/core@0.0.105

## 0.0.106

### Patch Changes

- Updated dependencies [[`a364cd1`](https://github.com/other-yuka/kyoli-gam/commit/a364cd1d523628e420f2cd50895dac963e083382)]:
  - opencode-multi-account-core@0.3.38
  - @kyoli-gam/core@0.0.104

## 0.0.105

### Patch Changes

- Updated dependencies [[`df183ea`](https://github.com/other-yuka/kyoli-gam/commit/df183ead01b70de708f5ddaaccf83dc56c9544b5)]:
  - opencode-multi-account-core@0.3.37
  - @kyoli-gam/core@0.0.103

## 0.0.104

### Patch Changes

- Updated dependencies [[`0ca7d81`](https://github.com/other-yuka/kyoli-gam/commit/0ca7d81b76dd3ef8aebc8b85ce171b71cd7592ec)]:
  - opencode-multi-account-core@0.3.36
  - @kyoli-gam/core@0.0.102

## 0.0.103

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.34
  - @kyoli-gam/core@0.0.101

## 0.0.102

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.33
  - @kyoli-gam/core@0.0.100

## 0.0.101

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.32
  - @kyoli-gam/core@0.0.99

## 0.0.100

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.31
  - @kyoli-gam/core@0.0.98

## 0.0.99

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.30
  - @kyoli-gam/core@0.0.97

## 0.0.98

### Patch Changes

- [#453](https://github.com/other-yuka/kyoli-gam/pull/453) [`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086) Thanks [@other-yuka](https://github.com/other-yuka)! - Use active quota windows, provider utilization claims, and distinct Retry-After cooldowns for Claude rate limits. Prevent stale success and usage results from restoring cleared limits across shared and gateway account paths.

- [#452](https://github.com/other-yuka/kyoli-gam/pull/452) [`47d1f33`](https://github.com/other-yuka/kyoli-gam/commit/47d1f333f26deac765f440cf35ed4c870312e2c7) Thanks [@other-yuka](https://github.com/other-yuka)! - Filter the unsupported Claude tool-change beta by model family and preserve canonical aliases for dated Claude 4.6+ catalog entries.
- Updated dependencies [[`33c308c`](https://github.com/other-yuka/kyoli-gam/commit/33c308c0d99988de5892afafb87841d1be034086)]:
  - opencode-multi-account-core@0.3.29
  - @kyoli-gam/core@0.0.96

## 0.0.97

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.28
  - @kyoli-gam/core@0.0.95

## 0.0.96

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.27
  - @kyoli-gam/core@0.0.94

## 0.0.95

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.26
  - @kyoli-gam/core@0.0.93

## 0.0.94

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.25
  - @kyoli-gam/core@0.0.92

## 0.0.93

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.24
  - @kyoli-gam/core@0.0.91

## 0.0.92

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.23
  - @kyoli-gam/core@0.0.90

## 0.0.91

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.22
  - @kyoli-gam/core@0.0.89

## 0.0.90

### Patch Changes

- [#428](https://github.com/other-yuka/kyoli-gam/pull/428) [`243e633`](https://github.com/other-yuka/kyoli-gam/commit/243e63336ca96f8297abc188135b6d1da548ee16) Thanks [@other-yuka](https://github.com/other-yuka)! - Preserve terminal bridge failures and protect OAuth and usage refreshes from
  overwriting concurrent account credentials.
- Updated dependencies [[`243e633`](https://github.com/other-yuka/kyoli-gam/commit/243e63336ca96f8297abc188135b6d1da548ee16)]:
  - @kyoli-gam/core@0.0.88

## 0.0.89

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.21
  - @kyoli-gam/core@0.0.87

## 0.0.88

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.20
  - @kyoli-gam/core@0.0.86

## 0.0.87

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.19
  - @kyoli-gam/core@0.0.85

## 0.0.86

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.18
  - @kyoli-gam/core@0.0.84

## 0.0.85

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.17
  - @kyoli-gam/core@0.0.83

## 0.0.84

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.16
  - @kyoli-gam/core@0.0.82

## 0.0.83

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.15
  - @kyoli-gam/core@0.0.81

## 0.0.82

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.14
  - @kyoli-gam/core@0.0.80

## 0.0.81

### Patch Changes

- Updated dependencies [[`a77312b`](https://github.com/other-yuka/kyoli-gam/commit/a77312b5555dde5d078d27b106d507e5d4ef3692)]:
  - @kyoli-gam/core@0.0.79

## 0.0.80

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.13
  - @kyoli-gam/core@0.0.78

## 0.0.79

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.12
  - @kyoli-gam/core@0.0.77

## 0.0.78

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.11
  - @kyoli-gam/core@0.0.76

## 0.0.77

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.10
  - @kyoli-gam/core@0.0.75

## 0.0.76

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.9
  - @kyoli-gam/core@0.0.74

## 0.0.75

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.8
  - @kyoli-gam/core@0.0.73

## 0.0.74

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.7
  - @kyoli-gam/core@0.0.72

## 0.0.73

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.6
  - @kyoli-gam/core@0.0.71

## 0.0.72

### Patch Changes

- Updated dependencies [[`18657a4`](https://github.com/other-yuka/kyoli-gam/commit/18657a4629db1bcdf03eedb72c130bb33a7cfcaa)]:
  - opencode-multi-account-core@0.3.5
  - @kyoli-gam/core@0.0.70

## 0.0.71

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.4
  - @kyoli-gam/core@0.0.69

## 0.0.70

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.3
  - @kyoli-gam/core@0.0.68

## 0.0.69

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.2
  - @kyoli-gam/core@0.0.67

## 0.0.68

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.3.1
  - @kyoli-gam/core@0.0.66

## 0.0.67

### Patch Changes

- Updated dependencies [[`d07f85f`](https://github.com/other-yuka/kyoli-gam/commit/d07f85f5068b8e8403c44931d7221c4ee8335566)]:
  - opencode-multi-account-core@0.3.0
  - @kyoli-gam/core@0.0.65

## 0.0.66

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.127
  - @kyoli-gam/core@0.0.64

## 0.0.65

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.126
  - @kyoli-gam/core@0.0.63

## 0.0.64

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.125
  - @kyoli-gam/core@0.0.62

## 0.0.63

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.124
  - @kyoli-gam/core@0.0.61

## 0.0.62

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.123
  - @kyoli-gam/core@0.0.60

## 0.0.61

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.122
  - @kyoli-gam/core@0.0.59

## 0.0.60

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.121
  - @kyoli-gam/core@0.0.58

## 0.0.59

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.120
  - @kyoli-gam/core@0.0.57

## 0.0.58

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.119
  - @kyoli-gam/core@0.0.56

## 0.0.57

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.118
  - @kyoli-gam/core@0.0.55

## 0.0.56

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.117
  - @kyoli-gam/core@0.0.54

## 0.0.55

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.116
  - @kyoli-gam/core@0.0.53

## 0.0.54

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.115
  - @kyoli-gam/core@0.0.52

## 0.0.53

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.114
  - @kyoli-gam/core@0.0.51

## 0.0.52

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.113
  - @kyoli-gam/core@0.0.50

## 0.0.51

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.112
  - @kyoli-gam/core@0.0.49

## 0.0.50

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.111
  - @kyoli-gam/core@0.0.48

## 0.0.49

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.110
  - @kyoli-gam/core@0.0.47

## 0.0.48

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.109
  - @kyoli-gam/core@0.0.46

## 0.0.47

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.108
  - @kyoli-gam/core@0.0.45

## 0.0.46

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.107
  - @kyoli-gam/core@0.0.44

## 0.0.45

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.106
  - @kyoli-gam/core@0.0.43

## 0.0.44

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.105
  - @kyoli-gam/core@0.0.42

## 0.0.43

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.104
  - @kyoli-gam/core@0.0.41

## 0.0.42

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.103
  - @kyoli-gam/core@0.0.40

## 0.0.41

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.102
  - @kyoli-gam/core@0.0.39

## 0.0.40

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.101
  - @kyoli-gam/core@0.0.38

## 0.0.39

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.100
  - @kyoli-gam/core@0.0.37

## 0.0.38

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.99
  - @kyoli-gam/core@0.0.36

## 0.0.37

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.98
  - @kyoli-gam/core@0.0.35

## 0.0.36

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.97
  - @kyoli-gam/core@0.0.34

## 0.0.35

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.96
  - @kyoli-gam/core@0.0.33

## 0.0.34

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.95
  - @kyoli-gam/core@0.0.32

## 0.0.33

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.94
  - @kyoli-gam/core@0.0.31

## 0.0.32

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.93
  - @kyoli-gam/core@0.0.30

## 0.0.31

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.92
  - @kyoli-gam/core@0.0.29

## 0.0.30

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.91
  - @kyoli-gam/core@0.0.28

## 0.0.29

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.90
  - @kyoli-gam/core@0.0.27

## 0.0.28

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.89
  - @kyoli-gam/core@0.0.26

## 0.0.27

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.88
  - @kyoli-gam/core@0.0.25

## 0.0.26

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.87
  - @kyoli-gam/core@0.0.24

## 0.0.25

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.86
  - @kyoli-gam/core@0.0.23

## 0.0.24

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.85
  - @kyoli-gam/core@0.0.22

## 0.0.23

### Patch Changes

- Updated dependencies [[`67b3b4e`](https://github.com/other-yuka/kyoli-gam/commit/67b3b4efef3426c56b8212b6256e4d5151375393)]:
  - opencode-multi-account-core@0.2.84
  - @kyoli-gam/core@0.0.21

## 0.0.22

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.83
  - @kyoli-gam/core@0.0.20

## 0.0.21

### Patch Changes

- Updated dependencies []:
  - opencode-multi-account-core@0.2.82
  - @kyoli-gam/core@0.0.19

## 0.0.20

### Patch Changes

- [#180](https://github.com/other-yuka/kyoli-gam/pull/180) [`670f55b`](https://github.com/other-yuka/kyoli-gam/commit/670f55b0d5b34d3fa54141758580ab76cd906326) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the bundled Claude Code fingerprint from a live Claude Code 2.1.204 capture and advance the max-tested compatibility range.

- Updated dependencies []:
  - @kyoli-gam/core@0.0.18

## 0.0.19

### Patch Changes

- [#175](https://github.com/other-yuka/kyoli-gam/pull/175) [`5d3c7cf`](https://github.com/other-yuka/kyoli-gam/commit/5d3c7cf0cf10b54ed5e426f5c605cd95809941d3) Thanks [@other-yuka](https://github.com/other-yuka)! - Rebake the bundled Claude Code fingerprint from a live Claude Code 2.1.202 capture.

- Updated dependencies []:
  - @kyoli-gam/core@0.0.17

## 0.0.18

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.16

## 0.0.17

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.15

## 0.0.16

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.14

## 0.0.15

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.13

## 0.0.14

### Patch Changes

- [#149](https://github.com/other-yuka/kyoli-gam/pull/149) [`7c2afdf`](https://github.com/other-yuka/kyoli-gam/commit/7c2afdfaf4f356e66d55e5cd9db254373b16a1ae) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh Claude Sonnet 5 metadata across the model registry, Claude Code provider, gateway bridge catalog, adaptive-thinking request handling, and CLI defaults.

- Updated dependencies []:
  - @kyoli-gam/core@0.0.12

## 0.0.13

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.11

## 0.0.12

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.10

## 0.0.11

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.9

## 0.0.10

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.8

## 0.0.9

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.7

## 0.0.8

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.6

## 0.0.7

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.5

## 0.0.6

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.4

## 0.0.5

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.3

## 0.0.4

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.2

## 0.0.3

### Patch Changes

- Updated dependencies []:
  - @kyoli-gam/core@0.0.1

## 0.0.2

### Patch Changes

- [#88](https://github.com/other-yuka/kyoli-gam/pull/88) [`6e86270`](https://github.com/other-yuka/kyoli-gam/commit/6e86270b294610f445e88ed99662f5e0a5da6daa) Thanks [@other-yuka](https://github.com/other-yuka)! - Refresh the bundled Claude Code fingerprint to 2.1.177 and install the Claude Code CLI in the scheduled doctor drift workflow.

## 0.0.1

### Patch Changes

- [#85](https://github.com/other-yuka/kyoli-gam/pull/85) [`6a705ba`](https://github.com/other-yuka/kyoli-gam/commit/6a705ba0b1771868fbfec93479c621cf62fa2212) Thanks [@other-yuka](https://github.com/other-yuka)! - Add Claude Code drift safety gates, client-system precedence framing, an obedience doctor check, and suspended Fable handling.
