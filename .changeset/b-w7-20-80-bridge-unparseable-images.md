---
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: Codex Claude bridge unparseable upstream responses and unconvertible images fail typed, never fabricated or silently dropped (B-W7-20/B-W7-80 closed)

An unparseable upstream 200 response (broken JSON, or JSON that is not an object) fell into `json().catch(() => undefined)` and `convertAnthropicMessageToResponsePayload` returned a bare response shell, which every response mode packaged as a completed empty result: the streaming path emitted `response.completed` with empty output, the non-streaming path returned the empty shell as a 200, and the compact path coerced the shell to `status: "completed"` - the fabrication class verified live in the PR-32 era. The unparseable case now returns a failed payload carrying the typed `upstream_error` ("Claude bridge received an unparseable upstream response."), so all three modes surface `response.failed` / `status: "failed"` and the caller decides fallback. Non-data-URL images (https URLs, missing `image_url`, non-base64 data URLs) were silently dropped from converted messages by `convertImageSource` returning `undefined`; per the bridge's image contract (matching the codex-chatgpt provider's base64-data-URL-only validation), unconvertible images now fail the conversion with a typed `invalid_request` 400 before the provider is called, and valid base64 data URLs still convert to Claude image blocks (guarded).

Changeset covers the gateway area per the PR-41 precedent: `@kyoli-gam/gateway` source changes cascade to `@kyoli-gam/cli` (workspace dependency), plus the fixed versioning trio.
