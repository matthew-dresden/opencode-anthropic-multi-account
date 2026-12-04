import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { AccountRuntimeFactory } from "../../src/runtime/factory";
import { AccountStore } from "../../src/accounts/store";
import { TOKEN_EXPIRY_BUFFER_MS } from "../../src/shared/constants";
import { resetExcludedBetas } from "../../src/request/betas";
import { clearRefreshMutex } from "../../src/oauth/token";
import { createMockClient, setupTestEnv } from "../helpers";

describe("B-W7-12: an outbound transform failure never sends the original body upstream", () => {
  let originalFetch: typeof globalThis.fetch;
  let cleanup: () => Promise<void>;
  let store: AccountStore;
  let client: ReturnType<typeof createMockClient>;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    store = new AccountStore();
    client = createMockClient();
    await store.addAccount({
      uuid: "acct-1",
      refreshToken: "refresh-1",
      accessToken: "access-1",
      expiresAt: Date.now() + TOKEN_EXPIRY_BUFFER_MS + 600_000,
      addedAt: Date.now(),
      lastUsed: Date.now(),
      enabled: true,
      planTier: "",
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    clearRefreshMutex();
    resetExcludedBetas();
    await cleanup();
  });

  test("a body the transform cannot parse fails the request typed; the upstream is never called", async () => {
    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-1");

    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ this body is not valid json",
    });

    expect(response.status).toBe(500);
    const payload = await response.json() as { error?: { type?: string; message?: string } };
    expect(payload.error?.type).toBe("internal_error");
    expect(payload.error?.message).toMatch(/outbound request transform failed/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a well-formed request still transforms and reaches the upstream (no over-tightening)", async () => {
    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-1");

    let upstreamBody = "";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      upstreamBody = typeof init?.body === "string" ? init.body : "";
      void input;
      return new Response("ok");
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(upstreamBody).toContain("\"model\"");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
