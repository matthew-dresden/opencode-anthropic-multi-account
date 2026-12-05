import { describe, expect, it, vi, afterEach, type MockInstance } from "vitest";
import { MemoryAccountStore, StickyAccountPool, type GatewayRequestContext } from "@kyoli-gam/core";
import {
  clampEffortAfterRejection,
  clampUnsupportedEffortInBody,
} from "../src/opencode-shared";
import {
  createClaudeCodeProvider,
  stampClaudeCodeCch,
} from "../src";

afterEach(() => {
  delete process.env.KYOLI_CLAUDE_DRAIN_TIMEOUT_MS;
  delete process.env.KYOLI_CLAUDE_PACE_JITTER_MS;
  delete process.env.KYOLI_CLAUDE_PACE_MIN_MS;
  delete process.env.KYOLI_CLAUDE_SESSION_IDLE_MS;
  delete process.env.KYOLI_CLAUDE_SESSION_JITTER_MS;
  delete process.env.KYOLI_CLAUDE_SESSION_MAX_AGE_MS;
  vi.restoreAllMocks();
});

async function createOAuthStore(): Promise<MemoryAccountStore> {
  const store = new MemoryAccountStore();
  await store.create({
    provider: "claude-code",
    kind: "oauth",
    credentials: {
      accessToken: "canary-bw7133-access",
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: "canary-bw7133-refresh",
    },
  });
  return store;
}

function messagesContext(sessionKey: string, extraBody: Record<string, unknown> = {}): GatewayRequestContext {
  const body = {
    model: "claude-code/claude-sonnet-4-5",
    max_tokens: 64,
    messages: [{ role: "user", content: "canary bw7133" }],
    ...extraBody,
  };
  return {
    request: new Request("http://127.0.0.1:2021/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    route: "/v1/messages",
    sessionKey,
    body,
    model: "claude-code/claude-sonnet-4-5",
  };
}

function loggedErrorLines(spy: MockInstance<typeof console.error>): string {
  return spy.mock.calls.map((call) => call.map((part) => String(part)).join(" ")).join("\n");
}

// B-W7-133: response-body degradations used to be silent - an unreadable
// error body disabled effort/beta detection, a non-JSON body skipped the
// tool-flow remap, a malformed SSE line passed through unremapped - all
// with no trace. The functional fallbacks stay; the silence closes.
describe("B-W7-133: response-body parse degradations surface typed", () => {
  it("an unreadable 400 error body warns naming the skipped effort/beta detection and still returns the upstream response", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createClaudeCodeProvider({
      accounts: new StickyAccountPool(await createOAuthStore()),
      baseUrl: "https://example.test",
      allowLiveMessages: true,
      usageRefresh: async () => ({ cachedUsageAt: Date.now() }),
      fetch: async () => {
        const erroringBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("bw7133-canary-body-read-failure"));
          },
        });
        return new Response(erroringBody, {
          status: 400,
          headers: { "content-type": "text/plain" },
        });
      },
    });

    const response = await provider.handleRequest(messagesContext("session-bw7133-unreadable"));

    expect(response.status).toBe(400);
    const logged = loggedErrorLines(errorSpy);
    expect(logged).toMatch(/unreadable/i);
    expect(logged).toMatch(/effort and beta rejection detection/i);
    expect(logged).toContain("400");
  });

  it("a non-JSON application/json response warns naming the skipped tool-flow remap and passes the body through unchanged", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const mangledBody = "<html>the gateway mangled this payload bw7133</html>";
    const provider = createClaudeCodeProvider({
      accounts: new StickyAccountPool(await createOAuthStore()),
      baseUrl: "https://example.test",
      allowLiveMessages: true,
      usageRefresh: async () => ({ cachedUsageAt: Date.now() }),
      fetch: async () =>
        new Response(mangledBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const response = await provider.handleRequest(messagesContext("session-bw7133-nonjson"));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(mangledBody);
    const logged = loggedErrorLines(errorSpy);
    expect(logged).toMatch(/not parseable JSON/i);
    expect(logged).toMatch(/tool-flow remapping/i);
  });

  it("a parseable JSON response remaps without any warn (the guard: the healthy path stays silent)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createClaudeCodeProvider({
      accounts: new StickyAccountPool(await createOAuthStore()),
      baseUrl: "https://example.test",
      allowLiveMessages: true,
      usageRefresh: async () => ({ cachedUsageAt: Date.now() }),
      fetch: async () =>
        new Response(JSON.stringify({ id: "msg_ok", type: "message" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const response = await provider.handleRequest(messagesContext("session-bw7133-healthy"));

    expect(response.status).toBe(200);
    expect(loggedErrorLines(errorSpy)).toBe("");
  });

  it("a malformed SSE data line warns naming the dropped remap and passes through unremapped", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createClaudeCodeProvider({
      accounts: new StickyAccountPool(await createOAuthStore()),
      baseUrl: "https://example.test",
      allowLiveMessages: true,
      usageRefresh: async () => ({ cachedUsageAt: Date.now() }),
      fetch: async () =>
        new Response(
          [
            'data: {"type":"message_start","message":{"id":"msg_bw7133","role":"assistant"}}',
            "",
            "data: {broken-json-bw7133",
            "",
            'data: {"type":"message_stop"}',
            "",
            "",
          ].join("\n"),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
    });

    const response = await provider.handleRequest(
      messagesContext("session-bw7133-sse", { stream: true }),
    );
    const downstream = await response.text();

    expect(response.status).toBe(200);
    expect(downstream).toContain("data: {broken-json-bw7133");
    const logged = loggedErrorLines(errorSpy);
    expect(logged).toMatch(/SSE data line/i);
    expect(logged).toMatch(/passed through unremapped/i);
  });

  it("a fully parseable SSE stream remaps without any warn (the guard: the healthy path stays silent)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = createClaudeCodeProvider({
      accounts: new StickyAccountPool(await createOAuthStore()),
      baseUrl: "https://example.test",
      allowLiveMessages: true,
      usageRefresh: async () => ({ cachedUsageAt: Date.now() }),
      fetch: async () =>
        new Response(
          [
            'data: {"type":"message_start","message":{"id":"msg_bw7133b","role":"assistant"}}',
            "",
            'data: {"type":"message_stop"}',
            "",
            "",
          ].join("\n"),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
    });

    const response = await provider.handleRequest(
      messagesContext("session-bw7133-sse-healthy", { stream: true }),
    );
    const downstream = await response.text();

    expect(response.status).toBe(200);
    expect(downstream).toContain("msg_bw7133b");
    expect(loggedErrorLines(errorSpy)).toBe("");
  });
});

// B-W7-136: a set-but-garbage numeric env used to collapse into undefined
// and silently fall through to the default - the operator believed the
// override was honored.
describe("B-W7-136: garbage numeric env vars warn naming the variable, the value, and the default", () => {
  it("a garbage KYOLI_CLAUDE_DRAIN_TIMEOUT_MS warns with the variable, the value, and the 300000 default", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.KYOLI_CLAUDE_DRAIN_TIMEOUT_MS = "abc";

    createClaudeCodeProvider({ allowLiveMessages: true });

    const logged = loggedErrorLines(errorSpy);
    expect(logged).toContain("KYOLI_CLAUDE_DRAIN_TIMEOUT_MS");
    expect(logged).toContain('"abc"');
    expect(logged).toContain("300000");
  });

  it("a negative KYOLI_CLAUDE_PACE_MIN_MS warns with the variable, the value, and the 0 default", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.KYOLI_CLAUDE_PACE_MIN_MS = "-5";

    createClaudeCodeProvider({ allowLiveMessages: true });

    const logged = loggedErrorLines(errorSpy);
    expect(logged).toContain("KYOLI_CLAUDE_PACE_MIN_MS");
    expect(logged).toContain('"-5"');
    expect(logged).toContain("the default 0 applies");
  });

  it("a garbage KYOLI_CLAUDE_SESSION_MAX_AGE_MS warns with the variable and the 0 default", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.KYOLI_CLAUDE_SESSION_MAX_AGE_MS = "not-a-number";

    createClaudeCodeProvider({ allowLiveMessages: true });

    const logged = loggedErrorLines(errorSpy);
    expect(logged).toContain("KYOLI_CLAUDE_SESSION_MAX_AGE_MS");
    expect(logged).toContain('"not-a-number"');
    expect(logged).toContain("the default 0 applies");
  });

  it("unset numeric env vars create the provider without any warn (the guard: defaults are benign)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    createClaudeCodeProvider({ allowLiveMessages: true });

    expect(loggedErrorLines(errorSpy)).toBe("");
  });
});

// B-W7-137: unparseable bodies at the effort clamps and the cch stamp used
// to pass upstream unclamped/unstamped with no trace - the pass-through is
// the only sane behavior for garbage, but it must be visible.
describe("B-W7-137: unparseable clamp/stamp inputs warn 'sent unclamped/unstamped'", () => {
  it("clampUnsupportedEffortInBody warns on an unparseable body and sends it unclamped", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const garbage = "not json at all";

    const result = clampUnsupportedEffortInBody(garbage, new Map([["claude-opus-5", ["high"]]]));

    expect(result.changed).toBe(false);
    expect(result.body).toBe(garbage);
    const logged = loggedErrorLines(errorSpy);
    expect(logged).toMatch(/not parseable JSON/i);
    expect(logged).toMatch(/sent unclamped/i);
  });

  it("clampEffortAfterRejection warns on an unparseable body and sends it unclamped", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const garbage = "{ broken request body";
    const supportedByModel = new Map<string, string[]>();

    const result = clampEffortAfterRejection(
      garbage,
      { rejected: "max", supported: ["high"] },
      supportedByModel,
    );

    expect(result.changed).toBe(false);
    expect(result.body).toBe(garbage);
    const logged = loggedErrorLines(errorSpy);
    expect(logged).toMatch(/not parseable JSON/i);
    expect(logged).toMatch(/sent unclamped/i);
  });

  it("clampUnsupportedEffortInBody still clamps a parseable body without any warn (the guard: behavior preserved)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = JSON.stringify({
      model: "claude-opus-5",
      output_config: { effort: "max" },
    });

    const result = clampUnsupportedEffortInBody(body, new Map([["claude-opus-5", ["high"]]]));

    expect(result.changed).toBe(true);
    expect(JSON.parse(String(result.body))).toMatchObject({
      model: "claude-opus-5",
      output_config: { effort: "high" },
    });
    expect(loggedErrorLines(errorSpy)).toBe("");
  });

  it("stampClaudeCodeCch warns on an unparseable body and sends it unstamped", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const garbage = "{ not json bw7137";

    const stamped = stampClaudeCodeCch(garbage);

    expect(stamped).toBe(garbage);
    const logged = loggedErrorLines(errorSpy);
    expect(logged).toMatch(/not parseable JSON/i);
    expect(logged).toMatch(/sent unstamped/i);
  });

  it("stampClaudeCodeCch still stamps a seeded billing body without any warn (the guard: behavior preserved)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = JSON.stringify({
      model: "claude-opus-4-8",
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.177.dd9; cc_entrypoint=sdk-cli; cch=00000;" },
      ],
    });

    const stamped = stampClaudeCodeCch(body, "2.1.177");

    expect(stamped).not.toBe(body);
    expect(stamped).toMatch(/cc_entrypoint=sdk-cli; cch=[0-9a-f]{5};/);
    expect(loggedErrorLines(errorSpy)).toBe("");
  });

  it("stampClaudeCodeCch leaves a parseable body without a billing block unstamped and silent (the guard: benign posture unchanged)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = JSON.stringify({ model: "claude-opus-4-8", messages: [] });

    expect(stampClaudeCodeCch(body)).toBe(body);
    expect(loggedErrorLines(errorSpy)).toBe("");
  });
});
