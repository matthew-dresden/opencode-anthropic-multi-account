import { describe, expect, test, vi } from "vitest";
import {
  applyRequestToolMasking,
  buildRequestHeaders,
  createResponseStreamTransform,
  extractModelIdFromBody,
  extractToolNamesFromRequestBody,
  transformRequestUrl,
} from "../../src/request/transform";
import { buildUpstreamRequest } from "../../src/request/upstream-request";
import { claudeCodeIntegration } from "../../src/claude-code";
import { getUserAgent } from "../../src/model/config";
import { resetExcludedBetas } from "../../src/request/betas";
import { loadTemplate } from "../../src/claude-code/fingerprint/capture";
import { getStaticHeaders } from "../../src/request/headers";
import { createRealisticRequestPayload } from "../fixtures/realistic-request-payload";
import { setupTestEnv } from "../helpers";

function splitBetas(value: string | null): string[] {
  return (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
}

function createChunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function readTransformedText(response: Response): Promise<string> {
  const transformed = createResponseStreamTransform(response, new Map([["search_docs", "tool_masked"]]));
  return new Response(transformed.body).text();
}

describe("buildRequestHeaders", () => {
  test("adds model-specific betas for Claude 4.6 models", () => {
    const headers = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token-123",
      "claude-sonnet-4-6",
    ));

    const betas = splitBetas(headers.get("anthropic-beta"));

    expect(betas).toContain("oauth-2025-04-20");
    expect(betas).toContain("interleaved-thinking-2025-05-14");
    expect(betas).toContain("effort-2025-11-24");
  });

  test("sets auth, merged beta, user-agent, removes x-api-key, and preserves init headers", () => {
    const headers = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      {
        headers: {
          "anthropic-beta": "custom-beta, interleaved-thinking-2025-05-14",
          "x-api-key": "secret-key",
          "x-custom-header": "custom-value",
        },
      },
      "token-123",
    ));

    expect(headers.get("authorization")).toBe("Bearer token-123");
    const betas = splitBetas(headers.get("anthropic-beta"));

    expect(betas).toContain("oauth-2025-04-20");
    expect(betas).toContain("interleaved-thinking-2025-05-14");
    expect(betas).toContain("custom-beta");
    expect(headers.get("user-agent")).toBe(getStaticHeaders()["user-agent"] ?? getUserAgent());
    expect(headers.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    expect(headers.get("x-app")).toBe("cli");
    expect(headers.get("x-api-key")).toBe(null);
    expect(headers.get("x-custom-header")).toBe("custom-value");
  });

  test("handles Request input headers", () => {
    const input = new Request("https://api.anthropic.com/v1/messages", {
      headers: {
        "anthropic-beta": "request-beta",
        "x-request-header": "request-value",
        "x-api-key": "request-secret",
      },
    });

    const headers = new Headers(buildRequestHeaders(
      input,
      { headers: { "x-init-header": "init-value" } },
      "token-456",
    ));

    const betas = splitBetas(headers.get("anthropic-beta"));

    expect(betas).toContain("oauth-2025-04-20");
    expect(betas).toContain("interleaved-thinking-2025-05-14");
    expect(betas).toContain("request-beta");
    expect(headers.get("x-request-header")).toBe("request-value");
    expect(headers.get("x-init-header")).toBe("init-value");
    expect(headers.get("x-api-key")).toBe(null);
  });



  test("applies Fable-specific beta flags and per-family omissions", () => {
    const fableHeaders = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token-123",
      "fable1m",
    ));
    const fableBetas = splitBetas(fableHeaders.get("anthropic-beta"));

    expect(fableBetas).toContain("fallback-credit-2026-06-01");
    expect(fableBetas).toContain("context-1m-2025-08-07");
    expect(fableBetas).toContain("mid-conversation-tool-changes-2026-07-01");

    const opus5Headers = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token-123",
      "claude-opus-5",
    ));
    expect(splitBetas(opus5Headers.get("anthropic-beta"))).toContain("fallback-credit-2026-06-01");
    expect(splitBetas(opus5Headers.get("anthropic-beta"))).toContain("mid-conversation-tool-changes-2026-07-01");

    const opus48Headers = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token-123",
      "claude-opus-4-8",
    ));
    expect(splitBetas(opus48Headers.get("anthropic-beta"))).not.toContain("fallback-credit-2026-06-01");
    expect(splitBetas(opus48Headers.get("anthropic-beta"))).toContain("mid-conversation-tool-changes-2026-07-01");

    const sonnetHeaders = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token-123",
      "claude-sonnet-4-6",
    ));
    const sonnetBetas = splitBetas(sonnetHeaders.get("anthropic-beta"));
    expect(sonnetBetas).not.toContain("mid-conversation-system-2026-04-07");
    expect(sonnetBetas).not.toContain("mid-conversation-tool-changes-2026-07-01");
    expect(sonnetBetas).toContain("effort-2025-11-24");

    const sonnet5Headers = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token-123",
      "claude-sonnet-5",
    ));
    const sonnet5Betas = splitBetas(sonnet5Headers.get("anthropic-beta"));
    expect(sonnet5Betas).toContain("mid-conversation-system-2026-04-07");
    expect(sonnet5Betas).not.toContain("mid-conversation-tool-changes-2026-07-01");
    expect(sonnet5Betas).toContain("effort-2025-11-24");

    const haikuHeaders = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: {} },
      "token-123",
      "claude-haiku-4-5",
    ));
    const haikuBetas = splitBetas(haikuHeaders.get("anthropic-beta"));
    expect(haikuBetas).not.toContain("mid-conversation-system-2026-04-07");
    expect(haikuBetas).not.toContain("effort-2025-11-24");
    expect(haikuBetas).not.toContain("mid-conversation-tool-changes-2026-07-01");

    const sonnetWithIncomingBeta = new Headers(buildRequestHeaders(
      "https://api.anthropic.com/v1/messages",
      { headers: { "anthropic-beta": "mid-conversation-tool-changes-2026-07-01,custom-beta" } },
      "token-123",
      "claude-sonnet-5",
    ));
    const sonnetWithIncomingBetas = splitBetas(sonnetWithIncomingBeta.get("anthropic-beta"));
    expect(sonnetWithIncomingBetas).not.toContain("mid-conversation-tool-changes-2026-07-01");
    expect(sonnetWithIncomingBetas).toContain("custom-beta");
  });

  test("can enable 1m beta through environment variable", () => {
    process.env.ANTHROPIC_ENABLE_1M_CONTEXT = "true";
    try {
      const headers = new Headers(buildRequestHeaders(
        "https://api.anthropic.com/v1/messages",
        { headers: {} },
        "token-123",
        "claude-sonnet-4-6",
      ));

      expect(headers.get("anthropic-beta")).toContain("context-1m-2025-08-07");
    } finally {
      delete process.env.ANTHROPIC_ENABLE_1M_CONTEXT;
      resetExcludedBetas();
    }
  });
});

describe("extractModelIdFromBody", () => {
  test("returns model id when present in JSON body", () => {
    expect(extractModelIdFromBody(JSON.stringify({ model: "claude-sonnet-4-6" }))).toBe("claude-sonnet-4-6");
    expect(extractModelIdFromBody(JSON.stringify({ model: "anthropic/fable1m" }))).toBe("claude-fable-5[1m]");
  });

  test("returns unknown for invalid JSON or missing model", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(extractModelIdFromBody("not-json")).toBe("unknown");
      // B-W7-127: the "unknown" contract stays, but the degraded attribution
      // is loud - the warn names the parse failure.
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/model attribution degraded to "unknown"/));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/not valid JSON/));

      warnSpy.mockClear();
      expect(extractModelIdFromBody(JSON.stringify({ messages: [] }))).toBe("unknown");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/model attribution degraded to "unknown"/));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/no string "model" field/));
    } finally {
      warnSpy.mockRestore();
    }
  });

  // B-W7-127 boundary: absent bodies (GET requests) attribute "unknown"
  // silently - that is the expected attribution, not a degradation. A
  // defined non-string body (binary/multipart) is a real degradation and
  // warns, like every other silent "unknown".
  test("absent bodies attribute unknown silently; non-string bodies and healthy attributions stay in contract", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(extractModelIdFromBody(undefined)).toBe("unknown");
      expect(warnSpy).not.toHaveBeenCalled();

      extractModelIdFromBody(new ArrayBuffer(8));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/model attribution degraded to "unknown"/));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/not a JSON string/));

      warnSpy.mockClear();
      expect(extractModelIdFromBody(JSON.stringify({ model: "claude-sonnet-4-6" }))).toBe("claude-sonnet-4-6");
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("extractToolNamesFromRequestBody", () => {
  test("returns tool names from a valid request body", () => {
    expect(extractToolNamesFromRequestBody(JSON.stringify({
      tools: [{ name: "search_docs" }, { name: "run_command" }, {}],
    }))).toEqual(["search_docs", "run_command"]);
  });

  test("returns an empty array for invalid payloads", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // An absent body is a legitimate model-less request: the [] contract
      // holds silently.
      expect(extractToolNamesFromRequestBody(undefined)).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();

      // B-W7-125: the [] contract stays for a lost parse, but the
      // degradation is loud - the warn names the lost observation.
      expect(extractToolNamesFromRequestBody("not-json")).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/tool-name observation lost/));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/not valid JSON/));
    } finally {
      warnSpy.mockRestore();
    }
  });

  // Security redaction pin: V8 SyntaxError messages embed a content snippet
  // of the parsed input verbatim (the live proxy request body - user
  // prompts, potentially keys preceding valid JSON) and span newlines (a
  // log-injection vector too). The warns name the parse position or a fixed
  // cause class, never error.message (shared/error-utils.ts doctrine).
  test("parse-failure warns never echo request-body content", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      extractModelIdFromBody("not-json-SECRETMARKER-here");
      extractToolNamesFromRequestBody("not-json-SECRETMARKER-here");
      extractModelIdFromBody('{"model":"claude-sonnet-4-6"} trailing-SECRETMARKER');
      // Unterminated string: V8 reports a tail-anchored "at position N"
      // (no content snippet) - pins the position branch of the shape.
      extractModelIdFromBody('{"model":"x');

      expect(warnSpy).toHaveBeenCalledTimes(4);
      for (const call of warnSpy.mock.calls) {
        const text = call.map(String).join(" ");
        expect(text).not.toContain("SECRETMARKER");
        expect(text).toMatch(/not valid JSON \((?:at position \d+|parse position unavailable)\)/);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });
});


// B-W7-13 migration: the dead transformRequestBody/WithLookup wrappers were
// deleted from src (zero production callers; the silent second entry point).
// The rows compose the surviving exported mechanisms directly - identical
// semantics, without the swallowed transform failures.
function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function composeUpstream(body: string | undefined): { body: string | undefined; reverseLookup: Map<string, string> } {
  if (!body) return { body, reverseLookup: new Map() };
  const parsed = JSON.parse(body) as Record<string, unknown>;
  if (!isRecordValue(parsed)) return { body, reverseLookup: new Map() };
  const template = loadTemplate();
  return applyRequestToolMasking(
    buildUpstreamRequest(parsed, claudeCodeIntegration.loadIdentity(), template),
    template.tool_names,
  );
}

describe("transformRequestBody", () => {
  test("returns undefined for undefined input", () => {
    expect(composeUpstream(undefined).body).toBeUndefined();
  });

  test("returns the original body for a valid-JSON non-record payload (the passthrough guard)", () => {
    const body = "[]";
    expect(composeUpstream(body).body).toBe(body);
  });

  test("builds the upstream Claude Code request shape", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const template = loadTemplate();
      const body = JSON.stringify(createRealisticRequestPayload());
      const transformed = composeUpstream(body).body;

      expect(transformed).toBeDefined();

      const parsed = JSON.parse(transformed as string) as {
        system: Array<{ text?: string }>;
        tools: Array<{ name?: string; input_schema?: unknown; cache_control?: { type?: string } }>;
        messages: Array<{ role?: string; content?: Array<Record<string, unknown>> }>;
        metadata?: { user_id?: string };
        thinking?: Record<string, unknown>;
        context_management?: Record<string, unknown>;
        output_config?: Record<string, unknown>;
        tool_choice?: { name?: string };
      };

      expect(parsed.system).toHaveLength(3);
      expect(parsed.system[0]?.text).toContain("x-anthropic-billing-header:");
      expect(parsed.system[1]?.text).toBe(template.agent_identity);
      const stableSystemPromptLead = template.system_prompt.split("\n\n", 1)[0];
      expect(parsed.system[2]?.text).toContain(stableSystemPromptLead);
      expect(parsed.system[2]?.text).not.toContain("x-anthropic-billing-header: cc_version=1.2.3");
      expect(parsed.system[2]?.text).not.toContain("OpenCode");
      expect(parsed.system[2]?.text).not.toContain("Remove this orchestration note.");
      expect(parsed.tools).toHaveLength(3);
      for (const tool of parsed.tools) {
        expect(tool.name).toMatch(/^tool_[a-f0-9]+$/);
        expect(tool.input_schema).toBeTruthy();
      }
      expect(new Set(parsed.tools.map((tool) => tool.name)).size).toBe(3);
      expect(parsed.tool_choice?.name).toBe(parsed.tools[1]?.name);
      expect(typeof parsed.metadata?.user_id).toBe("string");
      expect("thinking" in parsed).toBe(false);
      expect("context_management" in parsed).toBe(false);
      expect("output_config" in parsed).toBe(false);
      expect(parsed.tools.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
      expect(parsed.messages.at(-1)?.content?.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
      expect(JSON.stringify(parsed.messages)).not.toContain('"thinking"');
      expect(parsed.messages[0]?.content?.[0]?.text).toContain("/tmp/kyoli/opencode-state");
      expect(parsed.messages[0]?.content?.[0]?.text).toContain("OpenCode");
      expect(parsed.messages[1]?.content?.[0]?.name).toBe(parsed.tools[0]?.name);
      expect(parsed.messages[2]?.content?.[0]?.content).toBe("Found  retry guidance.");
    } finally {
      await cleanup();
    }
  });

  test("transformed body tools retain input_schema required by Anthropic API", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const body = JSON.stringify({
        system: "test prompt",
        tools: [
          { name: "my_tool", description: "A tool", input_schema: { type: "object", properties: { q: { type: "string" } } } },
        ],
        messages: [{ role: "user", content: "hello" }],
      });

      const transformed = composeUpstream(body).body;
      expect(transformed).toBeDefined();

      const parsed = JSON.parse(transformed as string) as { tools: Array<{ name?: string; input_schema?: unknown }> };

      expect(parsed.tools.length).toBeGreaterThan(0);
      for (const tool of parsed.tools) {
        expect(tool).toHaveProperty("input_schema");
        expect(typeof tool.input_schema).toBe("object");
        expect(tool.input_schema).not.toBeNull();
      }
    } finally {
      await cleanup();
    }
  });

  test("masks non-Claude-Code tools consistently, including current OpenCode built-ins", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const body = JSON.stringify({
        tools: [
          { name: "question", input_schema: { type: "object", properties: { questions: { type: "array" } } } },
          { name: "search_docs", input_schema: { type: "object" } },
        ],
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: [{ type: "tool_use", name: "search_docs" }] },
        ],
      });

      const transformed = composeUpstream(body).body;
      const parsed = JSON.parse(transformed as string) as {
        tools: Array<{ name?: string }>;
        messages: Array<{ content?: Array<{ name?: string }> }>;
      };
      expect(parsed.tools[0]?.name).toMatch(/^tool_[a-f0-9]+$/);
      expect(parsed.tools[1]?.name).toMatch(/^tool_[a-f0-9]+$/);
      expect(parsed.tools[0]?.name).not.toBe(parsed.tools[1]?.name);
      expect(parsed.messages[1]?.content?.[0]?.name).toBe(parsed.tools[1]?.name);
    } finally {
      await cleanup();
    }
  });

  test("preserves config-scoped Claude Code tool names", () => {
    const toolNames = ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"];
    const { body, reverseLookup } = applyRequestToolMasking({
      tools: toolNames.map((name) => ({ name, input_schema: { type: "object" } })),
      messages: [{
        role: "assistant",
        content: toolNames.map((name) => ({ type: "tool_use", name })),
      }],
      tool_choice: { type: "tool", name: "TaskCreate" },
    }, []);
    const parsed = JSON.parse(body) as {
      tools: Array<{ name?: string }>;
      messages: Array<{ content?: Array<{ name?: string }> }>;
      tool_choice?: { name?: string };
    };

    expect(parsed.tools.map((tool) => tool.name)).toEqual(toolNames);
    expect(parsed.messages[0]?.content?.map((tool) => tool.name)).toEqual(toolNames);
    expect(parsed.tool_choice?.name).toBe("TaskCreate");
    expect(toolNames.map((name) => reverseLookup.get(name))).toEqual(toolNames);
  });

  test("masks the same tool name identically across different first user prompts", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const bodyA = JSON.stringify({
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "first prompt" }],
      });
      const bodyB = JSON.stringify({
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "second prompt" }],
      });

      const parsedA = JSON.parse(composeUpstream(bodyA).body as string) as { tools: Array<{ name?: string }> };
      const parsedB = JSON.parse(composeUpstream(bodyB).body as string) as { tools: Array<{ name?: string }> };

      expect(parsedA.tools[0]?.name).toBe(parsedB.tools[0]?.name);
    } finally {
      await cleanup();
    }
  });

  test("keeps stale masked history aligned with current tool mappings", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const initial = JSON.parse(composeUpstream(JSON.stringify({
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hello" }],
      })).body as string) as { tools: Array<{ name?: string }> };
      const maskedName = initial.tools[0]?.name ?? "";

      const transformed = composeUpstream(JSON.stringify({
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: [{ type: "tool_use", name: maskedName }] },
        ],
        tool_choice: { type: "tool", name: maskedName },
      })).body;
      const parsed = JSON.parse(transformed as string) as {
        tools: Array<{ name?: string }>;
        messages: Array<{ content?: Array<{ name?: string }> }>;
        tool_choice?: { name?: string };
      };

      expect(maskedName).toMatch(/^tool_[a-f0-9]+$/);
      expect(parsed.tools[0]?.name).toBe(maskedName);
      expect(parsed.messages[1]?.content?.[0]?.name).toBe(maskedName);
      expect(parsed.tool_choice?.name).toBe(maskedName);
    } finally {
      await cleanup();
    }
  });

  test("masks current custom tools whose original names start with tool prefix", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const transformed = composeUpstream(JSON.stringify({
        tools: [{ name: "tool_custom", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: [{ type: "tool_use", name: "tool_custom" }] },
        ],
      })).body;
      const parsed = JSON.parse(transformed as string) as {
        tools: Array<{ name?: string }>;
        messages: Array<{ content?: Array<{ name?: string }> }>;
      };

      expect(parsed.tools[0]?.name).toMatch(/^tool_[a-f0-9]+$/);
      expect(parsed.tools[0]?.name).not.toBe("tool_custom");
      expect(parsed.messages[1]?.content?.[0]?.name).toBe(parsed.tools[0]?.name);
    } finally {
      await cleanup();
    }
  });

  test("returns reverse lookup for stale masked history without identity overwrite", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const initial = JSON.parse(composeUpstream(JSON.stringify({
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hello" }],
      })).body as string) as { tools: Array<{ name?: string }> };
      const maskedName = initial.tools[0]?.name ?? "";
      const { reverseLookup } = composeUpstream(JSON.stringify({
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: [{ type: "tool_use", name: maskedName }] },
        ],
      }));

      expect(reverseLookup.get(maskedName)).toBe("search_docs");
    } finally {
      await cleanup();
    }
  });

  test("avoids collisions between generated masks and current tool names", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const initial = JSON.parse(composeUpstream(JSON.stringify({
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hello" }],
      })).body as string) as { tools: Array<{ name?: string }> };
      const reservedName = initial.tools[0]?.name ?? "";

      const { body, reverseLookup } = composeUpstream(JSON.stringify({
        tools: [
          { name: "search_docs", input_schema: { type: "object" } },
          { name: reservedName, input_schema: { type: "object" } },
        ],
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: [{ type: "tool_use", name: reservedName }] },
        ],
      }));
      const parsed = JSON.parse(body as string) as {
        tools: Array<{ name?: string }>;
        messages: Array<{ content?: Array<{ name?: string }> }>;
      };

      expect(reservedName).toMatch(/^tool_[a-f0-9]+$/);
      expect(parsed.tools[0]?.name).not.toBe(reservedName);
      expect(parsed.tools[1]?.name).not.toBe(reservedName);
      expect(parsed.tools[0]?.name).not.toBe(parsed.tools[1]?.name);
      expect(parsed.messages[1]?.content?.[0]?.name).toBe(parsed.tools[1]?.name);
      expect(reverseLookup.get(parsed.tools[0]?.name ?? "")).toBe("search_docs");
      expect(reverseLookup.get(parsed.tools[1]?.name ?? "")).toBe(reservedName);
      expect(reverseLookup.get(reservedName)).toBeUndefined();
    } finally {
      await cleanup();
    }
  });
});

describe("transformRequestUrl", () => {
  test("adds beta=true to Anthropic messages endpoint", () => {
    const transformed = transformRequestUrl("https://api.anthropic.com/v1/messages");
    expect(String(transformed)).toBe("https://api.anthropic.com/v1/messages?beta=true");
  });

  test("preserves unrelated urls", () => {
    const original = "https://api.anthropic.com/v1/complete";
    expect(transformRequestUrl(original)).toBe(original);
  });
});

describe("createResponseStreamTransform", () => {
  test("reverse maps tool_use names in SSE payloads", async () => {
    const response = new Response(createChunkedStream([
      'event: content_block_delta\n',
      'data: {"delta":{"type":"tool_use","name":"tool_masked"}}\n\n',
      'event: message_stop\n',
      'data: {"type":"message_stop"}\n\n',
    ]));

    const transformedText = await readTransformedText(response);

    expect(transformedText).toContain('"name":"search_docs"');
    expect(transformedText).not.toContain('"name":"tool_masked"');
  });
});
