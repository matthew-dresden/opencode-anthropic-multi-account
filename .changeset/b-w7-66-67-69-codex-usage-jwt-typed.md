---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the Codex usage/jwt silent degradations surface typed (B-W7-66/B-W7-67/B-W7-69 closed)

An unparsable access-token JWT made Codex `fetchProfile` return `ok: true` with a fabricated `free` plan tier, which both quota flows persisted over the account's real cached plan (B-W7-66 closed). The unparsable case now fails typed - the reason names the cause class (claims not a JSON object), states that the cached plan tier is preserved, and carries the remediation (re-authenticate to mint a fresh token) - and callers keep the cached tier exactly as they already do for other `ok: false` results. A parsable JWT with no plan claims still derives a real `free` tier; only the unparsable case changed.

A reset-credit status response with HTTP 200 but no parsable `available_count` field read as zero credits, so the operator was told nothing is banked when the response shape was actually broken (B-W7-67 closed). The missing count now throws the typed `CodexResetCreditsShapeError` (status, cause class, remediation; the raw body is carried as a structured field like `CodexRateLimitResetError`, never interpolated), which the existing redemption error path prints loud. A genuine explicit `available_count: 0` still reads as an honest zero.

The Codex token endpoint's `postTokenForm` swallowed a non-JSON 200 into `.catch(() => ({}))`, so schema validation failed with a generic `ValiError` while the real cause was discarded (B-W7-69 closed). The raw body is now parsed explicitly: invalid JSON throws the typed `CodexTokenResponseError` naming status, cause class, the sanitized tail-anchored parse position, and the remediation; a 200 body that fails `TokenResponseSchema` throws the same typed error naming the failed field and the structured schema vocabulary (kind, expected). The token endpoint's raw body is never attached to the error nor interpolated into any message - the surfaced cause carries status, field, and schema vocabulary only (the body can carry credential material; the raw-parse-message doctrine of record). The `Token request failed: ${status}` contract for non-OK statuses is unchanged.

Changeset covers the fixed versioning trio per the #28/#32 precedent (codex is a trio member). Only `opencode-codex-multi-account` source changed; nothing cascades - no package's manifest depends on `opencode-codex-multi-account` (verified by a dependency grep across all workspace package.json files).
