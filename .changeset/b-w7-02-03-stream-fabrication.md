---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: a dead Codex stream fails typed, never fabricates a clean response (the stream fabrication closed)

The Codex bridge fabricated clean completions for broken upstream streams. The chat stream's flush path emitted a fabricated finish_reason "stop" chunk with a [DONE] marker whenever the upstream stream ended without a completion event, so a dead or truncated stream reached the client as a clean, successful completion (B-W7-02). The Responses collapse path returned ok: true with a synthesized "completed" response whenever the upstream body was empty, non-SSE, or entirely unparseable, so a transport failure reached the client as a fabricated completed response with no output (B-W7-03). Both paths now surface the typed account failure signal instead: the flush path terminates the chat stream with the standard SSE error frame plus [DONE] (the same form the mid-stream failure arm already emits), distinguishing a stream that died without emitting content (upstream_stream_died) from one that delivered content and then died (upstream_stream_truncated; the already-delivered content chunks are preserved), and the collapse path returns the typed transport failure (upstream_stream_unparseable) when zero valid frames were parsed while keeping a stream with valid frames but no output as a legitimate completed empty response.
