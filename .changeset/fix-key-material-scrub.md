---
"opencode-multi-account-core": patch
"opencode-codex-multi-account": patch
"opencode-anthropic-multi-account": patch
"@kyoli-gam/core": patch
"@kyoli-gam/cli": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/provider-claude-code": patch
"@kyoli-gam/provider-codex-chatgpt": patch
---

Fix: key text is scrubbed from error text, log entries, request-audit rows and the named client-facing error paths, and a malformed key is refused as a set at load and on write.

On Node 22 the host's own `Headers.set` / `fetch` error embeds the offending header value when it contains a newline, CR or NUL, and the old scrubber (`sanitizeError` in the anthropic plugin) stopped at the first whitespace, so the tail of a multi-line key reached thrown errors, logs, the gateway request log and persisted failure messages. (Checked with Node 22.23.2 and Bun 1.4.5: the Node errors include the value, the Bun errors do not.) One scrubber, `redact.ts` in `opencode-multi-account-core`, replaces it: error text goes through `errorMessage()`, the `client.app.log` entries through `redactValue()`, both request-log stores and the persisted `lastFailureMessage` scrub what they store, and `Authorization: Bearer` values are built by `bearerAuthorization()`. Registered access and refresh tokens, `Bearer <token>` values, `sk-ant-` tokens and signed JWTs are replaced; a string under 8 characters is not registered and a secret in another form is not recognised. The client-facing error text scrubbed is limited to the sites named in the multi-account-core README ("Key material"); streamed upstream bodies and the codex-chatgpt chat-completions error objects are not scrubbed. `sanitizeError` is deleted: it was a module-level function in the anthropic plugin's `shared/error-utils.ts` and was not exported from the package entry (which exports only the plugin and the default definition).

A token with a control character, whitespace, a non-ASCII character or more than 16384 characters is now refused as a set. Loading the accounts file throws `CorruptStorageError` with the new reason `key-material` (its `cause` is a `KeyMaterialError`; the refused file is left in place and no backup copy is written). Reading the `@kyoli-gam/core` SQLite account table, creating or updating an account in either `@kyoli-gam/core` store, writing the accounts file, and `bearerAuthorization()` throw `KeyMaterialError` directly. The error names the source, the zero-based index, the field and the reason class, with no key text. One new failure mode follows: a store that already holds such a token now fails to load until the token is fixed.

The scrubber's registry follows the credential lifecycle: an accounts file and an account row declare the tokens they hold, a rotated-out or removed token is released, and a value held by two owners is reference counted. Registering is not refused for capacity. If the registry bound (4096 strings or 1 MiB) is reached, the credential that does not fit is pending (it is not matched by the scrubber on its own until capacity frees; a form it shares with a registered credential is matched), logging replaces the string and object fields outside a short allowlist with `[REDACTED]` (in request-log rows that includes `model`, `accountId`, `sessionKey` and `message`), and one `registry-saturated` event is emitted per episode. A live credential is not evicted to make room.

The gateway's session-affinity fallback key changes from `fallback:<last 12 characters of the Authorization header>:<model>` to `fallback:<first 16 hex characters of the SHA-256 of the header>:<model>`, so the key holds a hash of the header and not the header text. Sticky sessions persisted under the old format are orphaned once (affinity re-forms on the next request; the old `sticky_sessions` rows stay until the purge, delete or clear admin endpoints remove them), and `request_logs` rows written before this change keep the old suffix until `POST /admin/request-logs/clear`. A gateway client key must be high-entropy, because the fingerprint is an unsalted, truncated hash.

Public API: additive. `opencode-multi-account-core` exports the `redact` module (scrubber, registry, `KeyMaterialError`, the constants) and `accountKeyEntries`, and `@kyoli-gam/core` re-exports seven of those names. The `CorruptStorageReason` union gains `"key-material"`: that is an additive change to the type, but a consumer that switches exhaustively on it needs a new case. No package-entry export is removed and no exported signature changed (`sanitizeError`, above, was not one).

Not covered: values under 8 characters, unsigned JWTs and secrets in other shapes; the call-site scanner (`tests/callsite-routing.test.ts`) checks the call-site shapes it can see and lists the evasions it does not catch.
