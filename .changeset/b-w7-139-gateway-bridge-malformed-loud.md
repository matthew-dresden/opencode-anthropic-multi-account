---
"@kyoli-gam/gateway": patch
---

The codex-claude bridge fails loud on malformed input instead of substituting empty values (B-W7-139.4, B-W7-139.5, B-W7-139.6).

A non-array upstream message `content` returns a failed response with a typed `upstream_error` naming the content type found, instead of a completed empty message. A non-empty SSE `data:` frame that is not a JSON object fails the stream with `response.failed` (byte count only, never the frame content) and the stream never completes afterwards; empty, comment, and `[DONE]` frames are still accepted. A `function_call` whose `arguments` are not a valid JSON object returns a typed 400 naming the `call_id` and tool name, instead of sending `input: {}` upstream; absent or empty arguments still mean a call without arguments.
