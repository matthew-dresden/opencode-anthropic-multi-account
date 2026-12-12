import { randomUUID } from "node:crypto";
import type {
  GatewayRequestContext,
  GatewayRoute,
  GatewayWebSocketContext,
  GatewayWebSocketMessage,
  ModelInfo,
  ProviderAdapter,
} from "@kyoli-gam/core";
import { jsonResponse, scrub, scrubIfString } from "@kyoli-gam/core";

const VIRTUAL_CODEX_CLAUDE_PREFIX = "kyoli-claude/";
const DEFAULT_CLAUDE_MAX_TOKENS = 4096;
// Client-supplied identifiers echoed in failure messages are bounded so a
// hostile or corrupt request cannot inflate the response. A caller may pass a
// stricter bound per request via CodexClaudeBridgeLimits.
const DEFAULT_MAX_ECHOED_IDENTIFIER_LENGTH = 128;
// An SSE frame with no separator must not grow the read buffer without bound:
// once the pending frame exceeds this byte cap the stream fails typed. A
// caller may pass a stricter cap per request via CodexClaudeBridgeLimits.
const DEFAULT_MAX_SSE_FRAME_BYTES = 1_048_576;
// Shared byte counter for echo and cap decisions: one encoder for the module,
// not a fresh TextEncoder per corrupted frame.
const byteEncoder = new TextEncoder();

export interface CodexClaudeBridgeLimits {
  maxEchoedIdentifierLength?: number;
  maxSseFrameBytes?: number;
}

const COMPACT_INSTRUCTIONS =
  "Summarize the conversation so a coding agent can continue with the same goals, decisions, files, commands, and unresolved issues. Keep it concise and operational.";

interface CodexClaudeBridgeInput {
  context: GatewayRequestContext;
  provider: ProviderAdapter;
  limits?: CodexClaudeBridgeLimits;
}

interface AnthropicMessageBody {
  max_tokens: number;
  messages: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  model: string;
  output_config?: { effort: string };
  stream: boolean;
  system?: string | Array<Record<string, unknown>>;
  tool_choice?: Record<string, unknown>;
  tools?: Array<Record<string, unknown>>;
}

interface StreamState {
  contentBlocks: Map<number, AnthropicContentBlockState>;
  failed: boolean;
  messageStopped: boolean;
  // Item indexes of function_call items that started streaming but have not
  // stopped yet. A response.failed payload omits them: their arguments would
  // default to "{}", and a client that executes any function_call it finds
  // could run an incomplete call.
  outputItems: Array<Record<string, unknown>>;
  outputText: string;
  response: Record<string, unknown>;
  unfinishedFunctionCallItemIndexes: Set<number>;
}

type AnthropicContentBlockState =
  | {
    index: number;
    itemIndex: number;
    text: string;
    type: "text";
  }
  | {
    argumentsText: string;
    callId: string;
    index: number;
    itemIndex: number;
    name: string;
    type: "tool_use";
  };

export function isCodexClaudeModel(model: string | undefined): boolean {
  return typeof model === "string" && model.startsWith(VIRTUAL_CODEX_CLAUDE_PREFIX);
}

function resolveLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(
      `CodexClaudeBridgeLimits.${name} must be a positive finite number, got ${String(value)}.`,
    );
  }
  return value;
}

function resolveLimits(limits?: CodexClaudeBridgeLimits): Required<CodexClaudeBridgeLimits> {
  return {
    maxEchoedIdentifierLength:
      resolveLimit(limits?.maxEchoedIdentifierLength, DEFAULT_MAX_ECHOED_IDENTIFIER_LENGTH, "maxEchoedIdentifierLength"),
    maxSseFrameBytes:
      resolveLimit(limits?.maxSseFrameBytes, DEFAULT_MAX_SSE_FRAME_BYTES, "maxSseFrameBytes"),
  };
}

export function codexClaudeModelToClaudeCodeModel(model: string): string {
  return `claude-code/${model.slice(VIRTUAL_CODEX_CLAUDE_PREFIX.length)}`;
}

export function toCodexClaudeModelEntry(model: ModelInfo): Record<string, unknown> | undefined {
  if (model.provider !== "claude-code") return undefined;
  if (!model.capabilities.includes("messages")) return undefined;
  if (!isCodexClaudeBridgeCandidate(model.upstreamId)) return undefined;

  const slug = `${VIRTUAL_CODEX_CLAUDE_PREFIX}${model.upstreamId}`;
  const contextWindow = readNumber(model.metadata?.max_context_window) ?? 200_000;
  return {
    slug,
    display_name: `${model.displayName ?? model.upstreamId} (Claude bridge)`,
    description: "Claude Code account routed through the Codex Responses bridge.",
    base_instructions: "You are Codex, a coding agent based on GPT-5.",
    default_reasoning_level: "medium",
    supported_reasoning_levels: [
      { effort: "low", description: "Fast responses with lighter reasoning" },
      { effort: "medium", description: "Balanced reasoning" },
      { effort: "high", description: "Deeper reasoning" },
    ],
    supported_in_api: true,
    priority: 10,
    minimal_client_version: null,
    additional_speed_tiers: [],
    service_tiers: [],
    availability_nux: null,
    upgrade: null,
    supports_reasoning_summaries: false,
    default_reasoning_summary: "none",
    support_verbosity: false,
    default_verbosity: "medium",
    apply_patch_tool_type: "freeform",
    web_search_tool_type: "text_and_image",
    truncation_policy: { mode: "tokens", limit: 10_000 },
    supports_parallel_tool_calls: model.capabilities.includes("tools"),
    shell_type: "shell_command",
    supports_image_detail_original: true,
    context_window: contextWindow,
    max_context_window: contextWindow,
    effective_context_window_percent: 90,
    experimental_supported_tools: [],
    input_modalities: ["text", "image"],
    supports_search_tool: true,
    available_in_plans: ["claude-code"],
    prefer_websockets: false,
    visibility: "list",
  };
}

function isCodexClaudeBridgeCandidate(upstreamId: string): boolean {
  return (
    /^claude-(sonnet|opus|haiku)-(?:4|[5-9]|\d{2,})(?:-\d+)*(?:\[1m\])?$/.test(upstreamId)
    || /^claude-fable-5(?:\[1m\])?$/.test(upstreamId)
  ) && !/-\d{8}$/.test(upstreamId);
}

export async function handleCodexClaudeBridgeRequest(
  input: CodexClaudeBridgeInput,
): Promise<Response> {
  if (input.context.route === "/backend-api/codex/responses/compact") {
    return handleCodexClaudeCompactBridgeRequest(input);
  }

  const body = readRecord(input.context.body);
  if (!body) {
    return jsonResponse(
      { error: { type: "invalid_request", message: "Codex Claude bridge requires a JSON object body." } },
      { status: 400 },
    );
  }

  const limits = resolveLimits(input.limits);
  const converted = convertCodexResponsesBodyToAnthropicMessages(body, limits);
  if (!converted.ok) return converted.response;

  const request = new Request(new URL("/v1/messages", input.context.request.url), {
    method: input.context.request.method,
    headers: input.context.request.headers,
    body: JSON.stringify(converted.body),
  });
  const upstream = await input.provider.handleRequest({
    request,
    route: "/v1/messages",
    sessionKey: input.context.sessionKey,
    body: converted.body,
    model: converted.body.model,
  });

  return convertAnthropicResponseToCodexResponses(upstream, {
    model: readString(body.model) ?? converted.body.model,
    stream: converted.body.stream,
  }, limits);
}

export async function handleCodexClaudeBridgeWebSocket(input: {
  context: GatewayWebSocketContext;
  provider: ProviderAdapter;
  limits?: CodexClaudeBridgeLimits;
}): Promise<void> {
  await input.context.websocket.accept({
    "x-codex-turn-state": input.context.request.headers.get("x-codex-turn-state") ?? randomUUID(),
  });

  while (true) {
    const message = await input.context.websocket.receive();
    if (message.type === "error") {
      // Fail typed (B-W7-19): a transport error surfaces to the client as a
      // typed failure frame with the cause, then the socket closes - never
      // repackaged as a clean close.
      const failureMessage = scrub(message.message);
      await sendWebSocketError(input.context, "upstream_error", failureMessage);
      await input.context.websocket.close(1011, failureMessage);
      return;
    }
    if (message.type === "close") {
      await input.context.websocket.close(message.code, message.reason);
      return;
    }
    if (message.type !== "text") {
      await sendWebSocketError(input.context, "unsupported_message", "Claude bridge only supports text WebSocket messages.");
      continue;
    }

    const body = readCodexWebSocketResponseBody(message);
    if (!body) {
      await sendWebSocketError(input.context, "invalid_request", "Claude bridge could not read response.create payload.");
      continue;
    }
    if (!isCodexClaudeModel(readString(body.model))) {
      await sendWebSocketError(input.context, "invalid_request", "Claude bridge WebSocket received a non kyoli-claude model.");
      continue;
    }

    const response = await handleCodexClaudeBridgeRequest({
      context: {
        request: new Request(new URL(input.context.route, input.context.request.url), {
          method: "POST",
          headers: input.context.request.headers,
          body: JSON.stringify(body),
        }),
        route: input.context.route,
        sessionKey: input.context.sessionKey,
        body,
        model: readString(body.model),
      },
      provider: input.provider,
      limits: input.limits,
    });
    await sendResponseOverWebSocket(input.context, response);
  }
}

async function handleCodexClaudeCompactBridgeRequest(
  input: CodexClaudeBridgeInput,
): Promise<Response> {
  const body = readRecord(input.context.body);
  if (!body) {
    return jsonResponse(
      { error: { type: "invalid_request", message: "Codex Claude compact bridge requires a JSON object body." } },
      { status: 400 },
    );
  }

  const compactBody = {
    ...body,
    instructions: collectCompactInstructions(body.instructions),
    stream: false,
  };
  const converted = convertCodexResponsesBodyToAnthropicMessages(compactBody, resolveLimits(input.limits));
  if (!converted.ok) return converted.response;

  const request = new Request(new URL("/v1/messages", input.context.request.url), {
    method: input.context.request.method,
    headers: input.context.request.headers,
    body: JSON.stringify(converted.body),
  });
  const upstream = await input.provider.handleRequest({
    request,
    route: "/v1/messages",
    sessionKey: input.context.sessionKey,
    body: converted.body,
    model: converted.body.model,
  });

  if (!upstream.ok) return upstream;
  const payload = await upstream.clone().json().catch(() => undefined);
  const responsePayload = convertAnthropicMessageToResponsePayload(
    payload,
    readString(body.model) ?? converted.body.model,
  );
  const error = readRecord(responsePayload.error);
  return jsonResponse({
    object: "response.compaction",
    type: "response.compact",
    status: responsePayload.status === "failed" ? "failed" : "completed",
    output: responsePayload.output,
    ...(error ? { error } : {}),
  });
}

function convertCodexResponsesBodyToAnthropicMessages(
  body: Record<string, unknown>,
  limits: Required<CodexClaudeBridgeLimits>,
):
  | { ok: true; body: AnthropicMessageBody }
  | { ok: false; response: Response } {
  const model = readString(body.model);
  if (!isCodexClaudeModel(model)) {
    return {
      ok: false,
      response: jsonResponse(
        { error: { type: "invalid_request", message: "Claude bridge requires a kyoli-claude/* model." } },
        { status: 400 },
      ),
    };
  }
  const modelSlug = model ?? "";

  const convertedInput = convertResponsesInput(body.input, limits);
  if (!convertedInput.ok) return convertedInput;

  const system = collectSystem(body.instructions, convertedInput.system);
  const stream = body.stream !== false;
  const messages = convertedInput.messages.length > 0
    ? convertedInput.messages
    : [{ role: "user", content: "" }];
  const result: AnthropicMessageBody = {
    model: codexClaudeModelToClaudeCodeModel(modelSlug),
    max_tokens: readPositiveInteger(body.max_output_tokens) ??
      readPositiveInteger(body.max_tokens) ??
      DEFAULT_CLAUDE_MAX_TOKENS,
    messages,
    stream,
  };

  if (system) result.system = system;
  const tools = convertResponsesTools(body.tools);
  if (tools.length > 0) result.tools = tools;
  const toolChoice = convertResponsesToolChoice(body.tool_choice);
  if (toolChoice) result.tool_choice = toolChoice;
  const metadata = readRecord(body.metadata);
  if (metadata) result.metadata = metadata;
  const effort = readReasoningEffort(body);
  if (effort) result.output_config = { effort };

  return { ok: true, body: result };
}

function readReasoningEffort(body: Record<string, unknown>): string | undefined {
  const reasoning = readRecord(body.reasoning);
  return readString(reasoning?.effort) ??
    readString(body.reasoning_effort) ??
    readString(body.reasoningEffort);
}

function readCodexWebSocketResponseBody(message: GatewayWebSocketMessage): Record<string, unknown> | undefined {
  if (message.type !== "text") return undefined;
  const record = readRecordFromJson(message.data);
  if (!record) return undefined;

  const body = readRecord(record.response) ??
    readRecord(record.request) ??
    readRecord(record.value) ??
    record;
  const model = readString(record.model) ??
    readString(readRecord(record.response)?.model) ??
    readString(readRecord(record.request)?.model) ??
    readString(readRecord(record.value)?.model);
  return model && !body.model ? { ...body, model } : body;
}

async function sendResponseOverWebSocket(
  context: GatewayWebSocketContext,
  response: Response,
): Promise<void> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    await sendSseResponseOverWebSocket(context, response);
    return;
  }

  const payload = contentType.includes("application/json")
    ? await response.text()
    : JSON.stringify({
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          type: "upstream_error",
          message: scrub(await response.text().catch(() => "Claude bridge request failed.")),
        },
      },
    });
  await context.websocket.sendText(payload);
}

async function sendSseResponseOverWebSocket(
  context: GatewayWebSocketContext,
  response: Response,
): Promise<void> {
  const text = await response.text();
  for (const frame of splitSseFrames(text)) {
    const data = readSseData(frame);
    if (!data || data === "[DONE]") continue;
    await context.websocket.sendText(data);
  }
}

function splitSseFrames(text: string): string[] {
  return text.split(/\r?\n\r?\n/).filter((frame) => frame.trim().length > 0);
}

async function sendWebSocketError(
  context: GatewayWebSocketContext,
  type: string,
  message: string,
): Promise<void> {
  await context.websocket.sendText(JSON.stringify({
    type: "response.failed",
    response: {
      status: "failed",
      error: { type, message },
    },
  }));
}

function convertResponsesInput(
  input: unknown,
  limits: Required<CodexClaudeBridgeLimits>,
):
  | { ok: true; messages: Array<Record<string, unknown>>; system: Array<Record<string, unknown>> }
  | { ok: false; response: Response } {
  if (typeof input === "string") {
    return {
      ok: true,
      messages: [{ role: "user", content: input }],
      system: [],
    };
  }
  if (!Array.isArray(input)) {
    return {
      ok: true,
      messages: [{ role: "user", content: "" }],
      system: [],
    };
  }

  const messages: Array<Record<string, unknown>> = [];
  const system: Array<Record<string, unknown>> = [];
  for (const item of input) {
    const record = readRecord(item);
    if (!record) continue;

    const type = readString(record.type);
    const role = readString(record.role);
    if (type === "function_call_output") {
      messages.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: readString(record.call_id) ?? readString(record.id) ?? `call_${randomUUID()}`,
          content: stringifyToolOutput(record.output),
        }],
      });
      continue;
    }
    if (type === "function_call") {
      const callId = readString(record.call_id) ?? readString(record.id);
      const name = readString(record.name) ?? "tool";
      const toolInput = parseToolArguments(record.arguments);
      if (!toolInput.ok) {
        // Fail typed (B-W7-139.6): arguments that are not a JSON object are
        // rejected with a typed invalid_request naming the call and the tool,
        // never replaced by {} (which would run the tool with no arguments).
        // The raw arguments are never echoed.
        return {
          ok: false,
          response: jsonResponse(
            {
              error: {
                type: "invalid_request",
                message: `Claude bridge function_call arguments are not a valid JSON object (call_id ${callId === undefined ? "<none>" : boundIdentifier(callId, limits.maxEchoedIdentifierLength)}, tool ${boundIdentifier(name, limits.maxEchoedIdentifierLength)}). Send the arguments as a JSON object string, e.g. "{}" for a call without arguments. This item may be a truncated earlier tool call replayed from the conversation history.`,
              },
            },
            { status: 400 },
          ),
        };
      }
      messages.push({
        role: "assistant",
        content: [{
          type: "tool_use",
          id: callId ?? `call_${randomUUID()}`,
          name,
          input: toolInput.input,
        }],
      });
      continue;
    }

    const content = convertMessageContent(record.content, role === "assistant" ? "assistant" : "user");
    if (!content.ok) return content;
    if (role === "system" || role === "developer") {
      system.push(...content.blocks);
      continue;
    }
    messages.push({
      role: role === "assistant" ? "assistant" : "user",
      content: content.blocks,
    });
  }

  return { ok: true, messages: coalesceMessages(messages), system };
}

function convertMessageContent(content: unknown, role: "assistant" | "user"):
  | { ok: true; blocks: Array<Record<string, unknown>> }
  | { ok: false; response: Response } {
  if (typeof content === "string") return { ok: true, blocks: [{ type: "text", text: content }] };
  if (!Array.isArray(content)) return { ok: true, blocks: [{ type: "text", text: "" }] };

  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    const record = readRecord(part);
    if (!record) continue;

    const type = readString(record.type);
    const text = readString(record.text);
    if (type === "text" || type === "input_text" || type === "output_text") {
      blocks.push({ type: "text", text: text ?? "" });
      continue;
    }
    if (type === "input_image" || type === "image") {
      const converted = convertImageSource(record);
      if (!converted.ok) {
        // Fail typed (B-W7-80): an image the bridge cannot convert is
        // rejected with a typed invalid_request - never silently removed
        // from the converted messages. The image contract matches the
        // codex-chatgpt provider: base64 image data URLs only.
        return {
          ok: false,
          response: jsonResponse(
            {
              error: {
                type: "invalid_request",
                message: `Claude bridge image conversion failed: ${converted.reason}.`,
              },
            },
            { status: 400 },
          ),
        };
      }
      blocks.push({ type: "image", source: converted.source });
      continue;
    }
    if (role === "user" && type === "tool_result") {
      blocks.push(record);
    }
  }

  return { ok: true, blocks: blocks.length > 0 ? blocks : [{ type: "text", text: "" }] };
}

function convertImageSource(
  record: Record<string, unknown>,
): { ok: true; source: Record<string, unknown> } | { ok: false; reason: string } {
  const imageUrl = readString(record.image_url) ?? readString(readRecord(record.image_url)?.url);
  if (!imageUrl) return { ok: false, reason: "image_url is missing" };

  const match = imageUrl.match(/^data:([^;]+);base64,(.*)$/);
  if (!match) return { ok: false, reason: "only base64 image data URLs can be bridged to Claude" };
  return {
    ok: true,
    source: {
      type: "base64",
      media_type: match[1],
      data: match[2],
    },
  };
}

function coalesceMessages(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const coalesced: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    const previous = coalesced.at(-1);
    if (
      previous &&
      previous.role === message.role &&
      Array.isArray(previous.content) &&
      Array.isArray(message.content)
    ) {
      previous.content = [...previous.content, ...message.content];
      continue;
    }
    coalesced.push(message);
  }
  return coalesced;
}

function collectSystem(instructions: unknown, blocks: Array<Record<string, unknown>>): string | Array<Record<string, unknown>> | undefined {
  const systemBlocks = [...blocks];
  if (typeof instructions === "string" && instructions.length > 0) {
    systemBlocks.unshift({ type: "text", text: instructions });
  }
  if (systemBlocks.length === 0) return undefined;
  if (systemBlocks.length === 1 && typeof systemBlocks[0]?.text === "string") {
    return systemBlocks[0].text;
  }
  return systemBlocks;
}

function collectCompactInstructions(instructions: unknown): string {
  if (typeof instructions === "string" && instructions.length > 0) {
    return `${instructions}\n\n${COMPACT_INSTRUCTIONS}`;
  }
  return COMPACT_INSTRUCTIONS;
}

function convertResponsesTools(tools: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(tools)) return [];

  const converted: Array<Record<string, unknown>> = [];
  for (const tool of tools) {
    const record = readRecord(tool);
    if (!record) continue;

    const name = readString(record.name);
    if (!name) continue;
    converted.push({
      name,
      description: readString(record.description),
      input_schema: readRecord(record.parameters) ?? readRecord(record.input_schema) ?? { type: "object" },
    });
  }
  return converted;
}

function convertResponsesToolChoice(choice: unknown): Record<string, unknown> | undefined {
  if (choice === "auto" || choice === undefined) return undefined;
  if (choice === "none") return { type: "none" };
  if (choice === "required") return { type: "any" };

  const record = readRecord(choice);
  const name = readString(record?.name) ?? readString(readRecord(record?.function)?.name);
  return name ? { type: "tool", name } : undefined;
}

async function convertAnthropicResponseToCodexResponses(
  upstream: Response,
  request: { model: string; stream: boolean },
  limits: Required<CodexClaudeBridgeLimits>,
): Promise<Response> {
  const contentType = upstream.headers.get("content-type") ?? "";
  if (!upstream.ok) return upstream;

  if (contentType.includes("text/event-stream")) {
    return convertAnthropicStreamToResponsesStream(upstream, request.model, limits);
  }

  if (!contentType.includes("application/json")) return upstream;

  const payload = await upstream.clone().json().catch(() => undefined);
  const responsePayload = convertAnthropicMessageToResponsePayload(payload, request.model);
  if (request.stream) {
    const terminalEvent = responsePayload.status === "failed"
      ? "response.failed"
      : "response.completed";
    return responsesEventStream([
      responsesEvent("response.created", { type: "response.created", response: responseShell(responsePayload) }),
      ...responsePayloadToEvents(responsePayload),
      responsesEvent(terminalEvent, { type: terminalEvent, response: responsePayload }),
    ]);
  }
  return jsonResponse(responsePayload, { status: upstream.status });
}

function convertAnthropicStreamToResponsesStream(
  upstream: Response,
  model: string,
  limits: Required<CodexClaudeBridgeLimits>,
): Response {
  if (!upstream.body) return upstream;

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state: StreamState = {
    contentBlocks: new Map(),
    failed: false,
    messageStopped: false,
    outputItems: [],
    outputText: "",
    response: createResponseShell(model),
    unfinishedFunctionCallItemIndexes: new Set(),
  };
  let buffer = "";
  let started = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const next = await reader.read();
        if (next.done) {
          buffer += decoder.decode();
          const finalEvents = drainAnthropicFrames(buffer, (frame) => convertAnthropicFrame(frame, state, limits.maxSseFrameBytes));
          for (const event of finalEvents.frames) controller.enqueue(encoder.encode(event));
          // An unterminated final frame is still a frame: a comment-only or
          // whitespace tail carries no data and is ignored, a valid one is
          // processed, and a truncated one fails the stream as corrupt.
          for (const event of convertAnthropicFrame(finalEvents.remainder, state, limits.maxSseFrameBytes)) {
            controller.enqueue(encoder.encode(event));
          }
          if (!state.failed && state.messageStopped) {
            controller.enqueue(encoder.encode(responsesEvent("response.completed", {
              type: "response.completed",
              response: finalizeResponse(state),
            })));
          } else if (!state.failed) {
            state.failed = true;
            controller.enqueue(encoder.encode(failedResponseEvent(state, {
              type: "upstream_error",
              message: "Claude bridge stream ended before message_stop.",
            })));
          }
          controller.close();
          return;
        }

        buffer += decoder.decode(next.value, { stream: true });
        const events = drainAnthropicFrames(buffer, (frame) => convertAnthropicFrame(frame, state, limits.maxSseFrameBytes));
        buffer = events.remainder;

        // bytes <= 3 * UTF-16 code units for any string (BMP characters take
        // at most 3 UTF-8 bytes, astral pairs 4 bytes per 2 units), so the
        // exact byte count is only measured when the cheap bound may exceed
        // the cap - not on every pull of a well-behaved stream.
        if (
          !state.failed
          && events.remainder.length * 3 > limits.maxSseFrameBytes
          && byteEncoder.encode(events.remainder).length > limits.maxSseFrameBytes
        ) {
          // AzDO #2966: a frame with no separator must not grow the read
          // buffer without bound. Fail typed and report only the configured
          // cap, never the buffered content.
          state.failed = true;
          events.frames.push(failedResponseEvent(state, normalizeBridgeFailure(
            undefined,
            `Claude bridge SSE frame buffer exceeded ${limits.maxSseFrameBytes} bytes before a frame separator; failing the stream.`,
          )));
        }

        if (!started) {
          started = true;
          controller.enqueue(encoder.encode(responsesEvent("response.created", {
            type: "response.created",
            response: state.response,
          })));
        }
        for (const event of events.frames) {
          controller.enqueue(encoder.encode(event));
        }
        if (state.failed) {
          // AzDO #2966: the response is terminally failed; stop draining the
          // upstream body. Cancellation is cleanup after the failed event is
          // already delivered: if the upstream stream ended or errored before
          // the cancel ran, the rejection carries no operational signal (the
          // failed event and the stream-ending error were already surfaced),
          // so rethrowing would only error an already-closed controller.
          controller.close();
          try {
            await reader.cancel("the Claude bridge failed the response");
          } catch {
            // The upstream stream already ended or errored; nothing left to release.
          }
          return;
        }
        if (events.frames.length > 0) return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return new Response(stream, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: {
      "cache-control": "no-cache",
      "content-type": "text/event-stream; charset=utf-8",
    },
  });
}

function drainAnthropicFrames(
  buffer: string,
  convert: (frame: string) => string[],
): { frames: string[]; remainder: string } {
  const frames: string[] = [];
  let remainder = buffer;

  while (true) {
    const normalizedIndex = remainder.indexOf("\n\n");
    const windowsIndex = remainder.indexOf("\r\n\r\n");
    const indexes = [normalizedIndex, windowsIndex].filter((index) => index >= 0);
    if (indexes.length === 0) return { frames, remainder };

    const index = Math.min(...indexes);
    const separatorLength = remainder.startsWith("\r\n\r\n", index) ? 4 : 2;
    const frame = remainder.slice(0, index);
    remainder = remainder.slice(index + separatorLength);
    if (frame.trim()) frames.push(...convert(frame));
  }
}

function convertAnthropicFrame(frame: string, state: StreamState, maxFrameBytes: number): string[] {
  const data = readSseData(frame);
  if (!data || data === "[DONE]") return [];

  if (state.failed) return [];

  // AzDO #2966: a single terminated frame is bounded too - a huge data line
  // with a separator never trips the read-buffer cap, but it must not be
  // parsed either. Only the byte count is reported, never the frame content.
  if (byteEncoder.encode(data).length > maxFrameBytes) {
    state.failed = true;
    return [failedResponseEvent(state, normalizeBridgeFailure(
      undefined,
      `Claude bridge SSE data frame exceeded ${maxFrameBytes} bytes; failing the stream.`,
    ))];
  }

  const payload = readRecordFromJson(data);
  if (!payload) {
    // Fail typed (B-W7-139.5): a non-empty data frame that is not a JSON
    // object is corruption. Dropping it would let a truncated or garbled
    // stream complete at message_stop, so the stream fails here. Only the
    // byte count is reported, never the frame content.
    state.failed = true;
    return [failedResponseEvent(state, normalizeBridgeFailure(
      undefined,
      `Claude bridge stream carried a corrupt SSE data frame (${byteEncoder.encode(data).length} bytes) that is not a JSON object. Retry the request; if it persists, check the upstream connection for truncation or proxy interference.`,
    ))];
  }

  const type = readString(payload.type);
  if (type === "message_start") {
    const message = readRecord(payload.message);
    state.response.id = readString(message?.id) ?? state.response.id;
    state.response.model = readString(message?.model) ?? state.response.model;
    return [];
  }
  if (type === "message_stop") {
    if (state.unfinishedFunctionCallItemIndexes.size > 0) {
      // AzDO #2966: message_stop with an open tool call is a truncated
      // message. Completing it would hand the client a function_call item
      // whose arguments default to "{}"; the stream fails typed instead.
      state.failed = true;
      return [failedResponseEvent(state, normalizeBridgeFailure(
        undefined,
        `Claude bridge stream reached message_stop with ${state.unfinishedFunctionCallItemIndexes.size} tool call(s) still streaming; failing the stream.`,
      ))];
    }
    state.messageStopped = true;
    return [];
  }
  if (type === "content_block_start") {
    const index = readNumber(payload.index) ?? state.contentBlocks.size;
    const block = readRecord(payload.content_block);
    return block ? startContentBlock(index, block, state) : [];
  }
  if (type === "content_block_delta") {
    const index = readNumber(payload.index);
    const delta = readRecord(payload.delta);
    return index === undefined || !delta ? [] : updateContentBlock(index, delta, state);
  }
  if (type === "content_block_stop") {
    const index = readNumber(payload.index);
    return index === undefined ? [] : stopContentBlock(index, state);
  }
  if (type === "error") {
    state.failed = true;
    return [failedResponseEvent(state, normalizeBridgeFailure(payload.error, "Claude bridge stream failed."))];
  }
  return [];
}

function startContentBlock(
  index: number,
  block: Record<string, unknown>,
  state: StreamState,
): string[] {
  const type = readString(block.type);
  if (type === "tool_use") {
    const callId = readString(block.id) ?? `call_${randomUUID()}`;
    const name = readString(block.name) ?? "tool";
    const itemIndex = state.outputItems.length;
    // Anthropic always sends input:{} at content_block_start and streams the
    // real arguments as input_json_delta fragments, so an empty input must not
    // seed the accumulated text (it would prefix the fragments with "{}").
    const seedInput = readRecord(block.input);
    const hasSeed = seedInput !== undefined && Object.keys(seedInput).length > 0;
    const item = {
      id: callId,
      type: "function_call",
      call_id: callId,
      name,
      arguments: JSON.stringify(seedInput ?? {}),
    };
    state.outputItems.push(item);
    state.unfinishedFunctionCallItemIndexes.add(itemIndex);
    state.contentBlocks.set(index, {
      argumentsText: hasSeed ? item.arguments : "",
      callId,
      index,
      itemIndex,
      name,
      type: "tool_use",
    });
    return [responsesEvent("response.output_item.added", {
      type: "response.output_item.added",
      output_index: itemIndex,
      item,
    })];
  }

  const itemIndex = ensureAssistantMessageItem(state);
  state.contentBlocks.set(index, {
    index,
    itemIndex,
    text: readString(block.text) ?? "",
    type: "text",
  });
  return [];
}

function updateContentBlock(
  index: number,
  delta: Record<string, unknown>,
  state: StreamState,
): string[] {
  const block = state.contentBlocks.get(index);
  if (!block) return [];

  const type = readString(delta.type);
  if (block.type === "text" && type === "text_delta") {
    const text = readString(delta.text) ?? "";
    block.text += text;
    state.outputText += text;
    appendAssistantText(state, text);
    return [responsesEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      output_index: block.itemIndex,
      content_index: 0,
      delta: text,
    })];
  }

  if (block.type === "tool_use" && type === "input_json_delta") {
    const deltaText = readString(delta.partial_json) ?? "";
    block.argumentsText += deltaText;
    return [responsesEvent("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      output_index: block.itemIndex,
      item_id: block.callId,
      call_id: block.callId,
      name: block.name,
      delta: deltaText,
    })];
  }
  return [];
}

function stopContentBlock(index: number, state: StreamState): string[] {
  const block = state.contentBlocks.get(index);
  if (!block) return [];

  state.contentBlocks.delete(index);
  if (block.type !== "tool_use") return [];

  // AzDO #2966: a tool call that stops with arguments that never became a
  // JSON object is a truncated call. Completing it would hand the client a
  // function_call item with broken arguments, so the stream fails typed and
  // reports only the byte count, never the arguments content.
  const argumentsText = block.argumentsText.trim();
  if (argumentsText.length > 0 && readRecordFromJson(argumentsText) === undefined) {
    state.failed = true;
    return [failedResponseEvent(state, normalizeBridgeFailure(
      undefined,
      `Claude bridge stopped a tool call whose streamed arguments are not a valid JSON object (${byteEncoder.encode(block.argumentsText).length} bytes). Retry the request; if it persists, check the upstream connection for truncation or proxy interference.`,
    ))];
  }

  const item = state.outputItems[block.itemIndex];
  if (item) item.arguments = block.argumentsText || "{}";
  state.unfinishedFunctionCallItemIndexes.delete(block.itemIndex);
  return [
    responsesEvent("response.function_call_arguments.done", {
      type: "response.function_call_arguments.done",
      output_index: block.itemIndex,
      item_id: block.callId,
      call_id: block.callId,
      name: block.name,
      arguments: block.argumentsText || "{}",
    }),
    responsesEvent("response.output_item.done", {
      type: "response.output_item.done",
      output_index: block.itemIndex,
      item,
    }),
  ];
}

function convertAnthropicMessageToResponsePayload(payload: unknown, model: string): Record<string, unknown> {
  const response = createResponseShell(model);
  const envelope = readRecord(payload);
  if (!envelope) {
    // Fail typed (B-W7-20): an unparseable upstream 200 must never become a
    // completed empty response shell. Every response mode (stream,
    // non-streaming, compact) already routes failed payloads to typed
    // failures, so the caller decides fallback.
    return {
      ...response,
      status: "failed",
      error: normalizeBridgeFailure(
        undefined,
        "Claude bridge received an unparseable upstream response.",
      ),
    };
  }
  const nestedResponse = readRecord(envelope.response);
  const message = nestedResponse ?? envelope;

  response.id = readString(message.id) ?? response.id;
  response.model = readString(message.model) ?? response.model;
  const failure = readJsonTerminalFailure(envelope, message);
  if (nestedResponse) {
    return {
      ...response,
      ...nestedResponse,
      status: failure ? "failed" : readString(nestedResponse.status) ?? "completed",
      output: Array.isArray(nestedResponse.output) ? nestedResponse.output : [],
      output_text: readString(nestedResponse.output_text) ?? "",
      ...(failure ? { error: failure } : {}),
    };
  }
  const state: StreamState = {
    contentBlocks: new Map(),
    failed: false,
    messageStopped: false,
    outputItems: [],
    outputText: "",
    response,
    unfinishedFunctionCallItemIndexes: new Set(),
  };

  if (!failure && !Array.isArray(message.content)) {
    // Fail typed (B-W7-139.4): a message whose content is not an array is
    // malformed, never an empty completed message. The failure names the type
    // found, never the content itself. An upstream-reported failure keeps its
    // own error and needs no content.
    return {
      ...response,
      status: "failed",
      error: normalizeBridgeFailure(
        undefined,
        `Claude bridge received an upstream message whose content is ${describeJsonType(message.content)}, expected an array of content blocks. Retry the request; if it persists, the upstream response format has changed.`,
      ),
    };
  }
  const content = Array.isArray(message.content) ? message.content : [];
  for (const [index, part] of content.entries()) {
    const record = readRecord(part);
    if (!record) continue;
    startContentBlock(index, record, state);
    const type = readString(record.type);
    if (type === "text") {
      updateContentBlock(index, { type: "text_delta", text: readString(record.text) ?? "" }, state);
      stopContentBlock(index, state);
    }
    if (type === "tool_use") {
      // A JSON payload carries the complete arguments: stop the block so the
      // call is validated and marked complete (AzDO #2966).
      stopContentBlock(index, state);
    }
  }

  const finalized = finalizeResponse(state);
  return failure ? failedResponsePayload(state, failure) : finalized;
}

function readJsonTerminalFailure(
  envelope: Record<string, unknown>,
  message: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const type = readString(envelope.type);
  const hasError = "error" in envelope || "error" in message;
  if (
    type !== "error"
    && type !== "response.failed"
    && readString(message.status) !== "failed"
    && readString(envelope.status) !== "failed"
    && !hasError
  ) {
    return undefined;
  }
  return normalizeBridgeFailure(
    message.error ?? envelope.error,
    "Claude bridge request failed.",
  );
}

function normalizeBridgeFailure(
  value: unknown,
  fallbackMessage: string,
): Record<string, unknown> {
  const error = readRecord(value);
  return {
    ...error,
    type: readString(error?.type) ?? "upstream_error",
    message: readString(scrubIfString(error?.message)) ?? fallbackMessage,
  };
}

function responsePayloadToEvents(payload: Record<string, unknown>): string[] {
  const output = Array.isArray(payload.output) ? payload.output : [];
  const events: string[] = [];
  for (const [index, item] of output.entries()) {
    const record = readRecord(item);
    if (!record) continue;
    events.push(responsesEvent("response.output_item.added", {
      type: "response.output_item.added",
      output_index: index,
      item: record,
    }));
    if (record.type === "message") {
      for (const content of Array.isArray(record.content) ? record.content : []) {
        const text = readString(readRecord(content)?.text);
        if (text) {
          events.push(responsesEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            output_index: index,
            content_index: 0,
            delta: text,
          }));
        }
      }
    }
    events.push(responsesEvent("response.output_item.done", {
      type: "response.output_item.done",
      output_index: index,
      item: record,
    }));
  }
  return events;
}

function responseShell(response: Record<string, unknown>): Record<string, unknown> {
  const created: Record<string, unknown> = {
    ...response,
    status: "in_progress",
    output: [],
    output_text: "",
  };
  delete created.error;
  return created;
}

function createResponseShell(model: string): Record<string, unknown> {
  return {
    id: `resp_${randomUUID()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: "in_progress",
    output: [],
    output_text: "",
  };
}

function finalizeResponse(state: StreamState): Record<string, unknown> {
  return {
    ...state.response,
    status: "completed",
    output: state.outputItems,
    output_text: state.outputText,
  };
}

function failedResponseEvent(state: StreamState, error: Record<string, unknown>): string {
  return responsesEvent("response.failed", {
    type: "response.failed",
    response: failedResponsePayload(state, error),
  });
}

function failedResponsePayload(state: StreamState, error: Record<string, unknown>): Record<string, unknown> {
  // AzDO #2966: a response.failed payload must not carry started-but-
  // unfinished function_call items - their arguments would default to "{}",
  // and a client that executes any function_call it finds could run an
  // incomplete call. Unfinished calls are omitted; completed calls and
  // message items stay.
  return {
    ...finalizeResponse(state),
    status: "failed",
    error,
    output: state.outputItems.filter((item, index) =>
      item.type !== "function_call"
      || !state.unfinishedFunctionCallItemIndexes.has(index)),
  };
}

function ensureAssistantMessageItem(state: StreamState): number {
  const index = state.outputItems.findIndex((item) => item.type === "message");
  if (index >= 0) return index;

  const nextIndex = state.outputItems.length;
  state.outputItems.push({
    id: `msg_${randomUUID()}`,
    type: "message",
    status: "in_progress",
    role: "assistant",
    content: [{ type: "output_text", text: "", annotations: [] }],
  });
  return nextIndex;
}

function appendAssistantText(state: StreamState, text: string): void {
  const itemIndex = ensureAssistantMessageItem(state);
  const item = state.outputItems[itemIndex];
  const content = Array.isArray(item?.content) ? item.content : [];
  const first = readRecord(content[0]);
  if (first) {
    first.text = `${readString(first.text) ?? ""}${text}`;
  }
  if (item) item.status = "completed";
}

function responsesEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function responsesEventStream(events: string[]): Response {
  return new Response(events.join(""), {
    headers: {
      "cache-control": "no-cache",
      "content-type": "text/event-stream; charset=utf-8",
    },
  });
}

// A frame whose joined data is empty or whitespace-only (for example only empty
// `data:` lines) carries no data and reads as absent. Both consumers skip it:
// the stream converter (convertAnthropicFrame) and the WebSocket forwarder
// (sendSseResponseOverWebSocket).
function readSseData(frame: string): string | undefined {
  const lines = frame.split(/\r?\n/);
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  return data.trim().length > 0 ? data : undefined;
}

function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "missing";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

function boundIdentifier(value: string, maxLength: number): string {
  // Bound by code point so a surrogate pair is never split.
  const codePoints = Array.from(value);
  return codePoints.length > maxLength
    ? `${codePoints.slice(0, maxLength).join("")}…`
    : value;
}

function readRecordFromJson(value: string): Record<string, unknown> | undefined {
  try {
    return readRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function stringifyToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? "");
}

function parseToolArguments(value: unknown):
  | { ok: true; input: Record<string, unknown> }
  | { ok: false } {
  // A no-argument call legitimately carries absent or empty arguments (the
  // bridge itself emits "{}" for an empty argument stream).
  if (value === undefined || (typeof value === "string" && value.trim().length === 0)) {
    return { ok: true, input: {} };
  }
  if (typeof value !== "string") {
    const record = readRecord(value);
    return record ? { ok: true, input: record } : { ok: false };
  }
  const record = readRecordFromJson(value);
  return record ? { ok: true, input: record } : { ok: false };
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : undefined;
  return parsed && Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}
