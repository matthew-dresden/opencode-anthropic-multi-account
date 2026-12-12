---
"@kyoli-gam/gateway": patch
---

The codex-claude bridge hardens its failure paths (Azure DevOps #2966).

A `response.failed` payload no longer carries started-but-unfinished `function_call` items: a tool call whose `content_block_start` arrived but whose arguments never stopped streaming is omitted from the failed response's `output`, because its arguments would default to `"{}"` and a client that executes any function_call it finds could run an incomplete call. Completed function_call items and message items stay in the failed output. A streamed tool call that stops with accumulated arguments that are not a valid JSON object now fails the stream with a typed `upstream_error` (byte count only, never the arguments content) instead of emitting `response.function_call_arguments.done` and `response.output_item.done` for a broken call.

After a terminal stream failure (corrupt frame, oversized frame, failed tool-call stop) the bridge cancels the upstream reader instead of draining the rest of the upstream body, and closes the converted stream right after the failed event.

The SSE read buffer is capped: a frame with no separator that grows past the cap fails the stream with a typed `upstream_error` naming the configured cap in bytes, never the buffered content. The default cap is 1 MiB. Both the cap and the identifier echo bound are caller-configurable per request via the new optional `limits` input (`maxSseFrameBytes`, `maxEchoedIdentifierLength`); non-positive or non-finite values are rejected with a `TypeError` at request time. A shared module-level byte encoder replaces the per-corrupt-frame `TextEncoder` allocations.
