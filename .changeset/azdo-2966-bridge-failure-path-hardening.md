---
"@kyoli-gam/gateway": patch
---

The codex-claude bridge hardens its failure paths (Azure DevOps #2966).

A `response.failed` payload no longer carries started-but-unfinished `function_call` items: a tool call whose `content_block_start` arrived but whose arguments never stopped streaming is omitted from the failed response's `output`, because its arguments would default to `"{}"` and a client that executes any function_call it finds could run an incomplete call. Completed function_call items and message items stay. A streamed tool call that stops with accumulated arguments that are not a valid JSON object fails the stream with a typed `upstream_error` (byte count only, never the arguments content) instead of emitting `response.function_call_arguments.done` and `response.output_item.done` for a broken call. A `message_stop` that arrives while a tool call is still streaming fails the stream the same way instead of completing a `"{}"`-argument call.

After any terminal stream failure (for example a corrupt frame, an oversized frame or buffer, a failed tool-call stop, or a `message_stop` with an open tool call) the bridge cancels the upstream reader instead of draining the rest of the upstream body, and closes the converted stream right after the failed event.

SSE frames are size-capped: the default cap is 1 MiB (`DEFAULT_MAX_SSE_FRAME_BYTES`). A frame with no separator that grows the read buffer past the cap fails the stream typed, and a single terminated `data:` frame whose payload exceeds the cap fails the stream before it is parsed - both name only the configured cap in bytes, never the buffered or frame content. The cap and the identifier echo bound are caller-configurable per request via the new optional `limits` input (`maxSseFrameBytes`, `maxEchoedIdentifierLength`), honored on the HTTP and WebSocket bridge paths alike; non-positive or non-finite values are rejected with a `TypeError` at request time before the provider is called. A shared module-level byte encoder replaces the per-corrupt-frame `TextEncoder` allocations.
