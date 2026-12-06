---
"@kyoli-gam/gateway": patch
---

The codex-claude bridge fails loud on malformed input instead of substituting empty values (B-W7-139.4, B-W7-139.5, B-W7-139.6).

A non-array upstream message `content` returns a failed response with a typed `upstream_error` naming the content type found, instead of a completed empty message. A non-empty SSE `data:` frame that is not a JSON object fails the stream with `response.failed` (byte count only, never the frame content) and the stream never completes afterwards; empty, comment, and `[DONE]` frames are still accepted. A `function_call` whose `arguments` are not a valid JSON object returns a typed 400 naming the `call_id` and tool name, instead of sending `input: {}` upstream; absent or empty arguments still mean a call without arguments.

Follow-up hardening in the same change:

- The failure messages echo the client-supplied `call_id` and tool name bounded to 128 code points (a surrogate pair is never split) with an ellipsis, and the 400 notes that the item may be a truncated earlier tool call replayed from history. A JSON `null` `arguments` value is rejected with the same 400; only absent or whitespace-only arguments mean a call without arguments.
- A streamed tool call now emits valid JSON arguments: the empty `input: {}` that Anthropic always sends at `content_block_start` no longer seeds the accumulated arguments, which previously produced `{}{"cmd":"ls"}` for a call built from `input_json_delta` fragments (unmasked by the new arguments check when such an item is replayed). An `input: {}` call with no deltas still emits `"{}"`.
- An unterminated final SSE frame at end of stream is no longer dropped: a truncated one fails the stream as corrupt, a valid one is processed, and a comment-only or whitespace tail is ignored. A frame whose data lines are all empty is treated as absent.

Two behavior changes to note: a stream that ends in a bare `message_stop` frame with no trailing blank line used to fail as "ended before message_stop" and now completes through the end-of-stream tail processing (a valid final frame is processed; a truncated or corrupt tail fails). And `readSseData` now treats whitespace-only joined data as absent, so a frame of only empty `data:` lines is skipped by both the stream converter and the WebSocket forwarder (the forwarder previously sent `"\n"` as a text frame).
