import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import * as anthropicOAuth from "../src/oauth/anthropic-oauth";
import { AccountRuntimeFactory } from "../src/runtime/factory";
import { AccountStore } from "../src/accounts/store";
import { executeWithAccountRotation } from "../src/runtime/executor";
import { TOKEN_EXPIRY_BUFFER_MS } from "../src/shared/constants";
import { resetExcludedBetas } from "../src/request/betas";
import { clearRefreshMutex } from "../src/oauth/token";
import {
  resetHeartbeatForTest,
  setHeartbeatTestOverridesForTest,
  startHeartbeat,
} from "../src/session-heartbeat";
import { createMockClient, setupTestEnv } from "./helpers";
import type { ManagedAccount, PluginClient } from "../src/shared/types";
import type { ExecutorAccountManager, ExecutorRuntimeFactory } from "opencode-multi-account-core";

const { ClaudeMultiAuthPlugin } = await import("../src/index");

const ACCOUNTS_FILENAME = "anthropic-multi-account-accounts.json";

function toHeaders(headers: HeadersInit | undefined): Headers {
  return new Headers(headers);
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function createExecutorAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    index: 0,
    uuid: "acct-1",
    email: "user-bw751@example.com",
    refreshToken: "rt-bw751",
    addedAt: Date.now(),
    lastUsed: Date.now(),
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    ...overrides,
  };
}

type MockAccountManager = ExecutorAccountManager & {
  getAccountCount: ReturnType<typeof vi.fn>;
  selectAccount: ReturnType<typeof vi.fn>;
  getActiveAccount: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
  markSuccessAtRevision: ReturnType<typeof vi.fn>;
  markRateLimited: ReturnType<typeof vi.fn>;
  markAuthFailure: ReturnType<typeof vi.fn>;
  markRevoked: ReturnType<typeof vi.fn>;
  hasAnyUsableAccount: ReturnType<typeof vi.fn>;
  getMinWaitTime: ReturnType<typeof vi.fn>;
  applyUsageCacheAtRevision: ReturnType<typeof vi.fn>;
};

function createMockManager(accounts: ManagedAccount[] = [createExecutorAccount()]): MockAccountManager {
  let selectIndex = 0;

  return {
    getAccountCount: vi.fn(() => accounts.length),
    selectAccount: vi.fn(() => {
      const acct = accounts[selectIndex % accounts.length];
      selectIndex += 1;
      return Promise.resolve(acct ?? null);
    }),
    getActiveAccount: vi.fn(() => accounts[0] ?? null),
    refresh: vi.fn(() => Promise.resolve()),
    markSuccessAtRevision: vi.fn(() => Promise.resolve()),
    markRateLimited: vi.fn(() => Promise.resolve()),
    markAuthFailure: vi.fn(() => Promise.resolve()),
    markRevoked: vi.fn(() => Promise.resolve()),
    hasAnyUsableAccount: vi.fn(() => true),
    getMinWaitTime: vi.fn(() => 0),
    applyUsageCacheAtRevision: vi.fn(() => Promise.resolve()),
  };
}

function createMockRuntimeFactory(
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): ExecutorRuntimeFactory & { getRuntime: ReturnType<typeof vi.fn>; invalidate: ReturnType<typeof vi.fn> } {
  return {
    getRuntime: vi.fn(() => Promise.resolve({ fetch: fetchFn })),
    invalidate: vi.fn(() => {}),
  };
}

function hasErrorLog(
  logs: Array<{ service: string; level: string; message: string }>,
  pattern: RegExp,
): boolean {
  return logs.some((entry) => entry.level === "error" && pattern.test(entry.message));
}

describe("B-W7-49: bootstrap auth sync failure surfaces loud - never debug-only", () => {
  let cleanup: () => Promise<void>;

  afterEach(async () => {
    resetHeartbeatForTest();
    resetExcludedBetas();
    if (cleanup) {
      await cleanup();
    }
  });

  // B-W7-151: the 5s vitest default starves this bootstrap-heavy test under
  // parallel load (observed >20s at ~26x CPU oversubscription); the assertions
  // are unchanged.
  it("an auth-store write failure during bootstrap sync logs an error naming the phase while the plugin still loads", { timeout: 60_000 }, async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    await writeFile(
      join(env.dir, ACCOUNTS_FILENAME),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            uuid: "acct-bw749",
            email: "user-bw749@example.com",
            planTier: "",
            refreshToken: "refresh-tok",
            accessToken: "access-tok",
            expiresAt: Date.now() + 3_600_000,
            addedAt: Date.now(),
            lastUsed: Date.now(),
            enabled: true,
            consecutiveAuthFailures: 0,
            isAuthDisabled: false,
          },
        ],
      }),
      "utf-8",
    );

    // Keep any lifecycle-started heartbeat off the network for the duration
    // of the plugin load.
    setHeartbeatTestOverridesForTest({
      fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof globalThis.fetch,
    });

    const client = createMockClient();
    const authSetSpy = vi.spyOn(client.auth, "set").mockRejectedValue(new Error("auth store write refused"));

    const plugin = await ClaudeMultiAuthPlugin({ client } as never);

    // The plugin still loads (the degradation is not a crash) ...
    expect(plugin).toBeTruthy();
    expect(authSetSpy).toHaveBeenCalled();

    // ... but the failed sync is surfaced loud, never at debug only.
    expect(hasErrorLog(client.logs, /bootstrap auth sync failed/i)).toBe(true);
    const entry = client.logs.find(
      (candidate) => candidate.level === "error" && /bootstrap auth sync failed/i.test(candidate.message),
    );
    expect(entry?.message).toContain("plugin-init");
  });

  it("a healthy fresh install logs no bootstrap sync error (no over-tightening)", async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;

    setHeartbeatTestOverridesForTest({
      fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof globalThis.fetch,
    });

    const client = createMockClient();
    const plugin = await ClaudeMultiAuthPlugin({ client } as never);

    expect(plugin).toBeTruthy();
    expect(hasErrorLog(client.logs, /bootstrap auth sync failed/i)).toBe(false);
  });
});

describe("B-W7-50: refreshed credentials that cannot be persisted surface loud", () => {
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
      uuid: "acct-bw750",
      refreshToken: "refresh-tok",
      accessToken: "expired-access",
      expiresAt: Date.now() - 1_000,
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

  it("a rejected auth.set after a successful refresh logs an error while the request still proceeds", async () => {
    vi.spyOn(anthropicOAuth, "refreshWithOAuth").mockResolvedValue({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    const authSetSpy = vi.spyOn(client.auth, "set").mockRejectedValue(new Error("auth store write refused"));

    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw750");

    let authorization = "";
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorization = toHeaders(init?.headers).get("authorization") ?? "";
      return new Response("ok");
    }) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: "{}",
    });

    // The refresh itself succeeded and the request still proceeds with the
    // new token ...
    expect(response.status).toBe(200);
    expect(authorization).toBe("Bearer new-access");
    expect(authSetSpy).toHaveBeenCalledTimes(1);

    // ... but the failed persistence is surfaced loud, never swallowed.
    expect(hasErrorLog(client.logs, /persist/i)).toBe(true);
    const entry = client.logs.find((candidate) => candidate.level === "error" && /persist/i.test(candidate.message));
    expect(entry?.message).toContain("acct-bw750");
  });

  it("a healthy persistence logs no error (no over-tightening)", async () => {
    vi.spyOn(anthropicOAuth, "refreshWithOAuth").mockResolvedValue({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    vi.spyOn(client.auth, "set").mockResolvedValue();

    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw750");

    globalThis.fetch = vi.fn(
      async () => new Response("ok"),
    ) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: "{}",
    });

    expect(response.status).toBe(200);
    expect(hasErrorLog(client.logs, /persist/i)).toBe(false);
  });
});

describe("B-W7-51: stale auth that cannot be cleared after exhaustion surfaces loud", () => {
  let client: PluginClient;

  beforeEach(() => {
    client = createMockClient();
  });

  it("a rejected auth.set during post-exhaustion clearing logs an error and the rotation error still propagates", async () => {
    const manager = createMockManager([createExecutorAccount()]);
    manager.hasAnyUsableAccount = vi.fn(() => false);
    vi.spyOn(client.auth, "set").mockRejectedValue(new Error("auth store write refused"));

    const fetchFn = vi.fn(() => Promise.resolve(jsonResponse({ error: "token has been revoked" }, 403)));
    const factory = createMockRuntimeFactory(fetchFn);

    await expect(
      executeWithAccountRotation(manager, factory, client, "https://api.example.com/v1/chat"),
    ).rejects.toThrow("All Anthropic accounts have been revoked or disabled");

    // The stale auth-clear failure is surfaced loud, never swallowed.
    expect(hasErrorLog((client as ReturnType<typeof createMockClient>).logs, /clear/i)).toBe(true);
  });

  it("a successful clear logs no error (no over-tightening)", async () => {
    const manager = createMockManager([createExecutorAccount()]);
    manager.hasAnyUsableAccount = vi.fn(() => false);
    vi.spyOn(client.auth, "set").mockResolvedValue();

    const fetchFn = vi.fn(() => Promise.resolve(jsonResponse({ error: "token has been revoked" }, 403)));
    const factory = createMockRuntimeFactory(fetchFn);

    await expect(
      executeWithAccountRotation(manager, factory, client, "https://api.example.com/v1/chat"),
    ).rejects.toThrow("All Anthropic accounts have been revoked or disabled");

    expect(hasErrorLog((client as ReturnType<typeof createMockClient>).logs, /clear/i)).toBe(false);
  });
});

describe("B-W7-52: persistent heartbeat failures surface loud - the silence ends at persistence", () => {
  afterEach(() => {
    resetHeartbeatForTest();
  });

  it("three consecutive network failures log an error naming the heartbeat", async () => {
    const client = createMockClient();
    const fetchMock = vi.fn(async () => {
      throw new Error("presence endpoint refused the connection");
    });

    setHeartbeatTestOverridesForTest({ fetch: fetchMock as unknown as typeof globalThis.fetch });

    const handle = startHeartbeat({
      sessionId: "s-bw752",
      deviceId: "d-bw752",
      accessToken: "tok-bw752",
      intervalMs: 20,
      client,
    });

    await vi.waitFor(
      async () => {
        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(hasErrorLog(client.logs, /heartbeat/i)).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );

    handle.stop();

    const entry = client.logs.find((candidate) => candidate.level === "error" && /heartbeat/i.test(candidate.message));
    expect(entry?.message).toMatch(/consecutive/i);
  });

  it("a persistent post-revocation 401 logs an error carrying the status", async () => {
    const client = createMockClient();
    const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));

    setHeartbeatTestOverridesForTest({ fetch: fetchMock as unknown as typeof globalThis.fetch });

    const handle = startHeartbeat({
      sessionId: "s-bw752b",
      deviceId: "d-bw752",
      accessToken: "tok-bw752",
      intervalMs: 20,
      client,
    });

    await vi.waitFor(
      async () => {
        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(hasErrorLog(client.logs, /heartbeat/i)).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );

    handle.stop();

    const entry = client.logs.find((candidate) => candidate.level === "error" && /heartbeat/i.test(candidate.message));
    expect(entry?.message).toContain("401");
  });

  // B-W7-151: the 5s vitest default plus the real-timer heartbeat loop starve
  // under parallel load (ticks get descheduled; the whole file ran >20s at
  // ~26x CPU oversubscription); the assertions are unchanged.
  it("intermittent failures never log - a success resets the streak (no over-tightening)", { timeout: 60_000 }, async () => {
    const client = createMockClient();
    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      // fail, fail, ok, fail, fail, ok, ... - never 3 consecutive
      if (callCount % 3 !== 0) {
        throw new Error("presence endpoint refused the connection");
      }
      return new Response(null, { status: 200 });
    });

    setHeartbeatTestOverridesForTest({ fetch: fetchMock as unknown as typeof globalThis.fetch });

    const handle = startHeartbeat({
      sessionId: "s-bw752c",
      deviceId: "d-bw752",
      accessToken: "tok-bw752",
      intervalMs: 20,
      client,
    });

    // B-W7-151: the 5s waitFor budget starves under parallel load (real-timer
    // heartbeat ticks get descheduled); the 6-tick assertion is unchanged.
    await vi.waitFor(async () => {
      expect(callCount).toBeGreaterThanOrEqual(6);
    }, { timeout: 15_000, interval: 20 });

    handle.stop();

    expect(hasErrorLog(client.logs, /heartbeat/i)).toBe(false);
  });
});

describe("B-W7-53: an unparseable response with a pending tool lookup fails typed - never returned un-remapped", () => {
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
      uuid: "acct-bw753",
      refreshToken: "refresh-tok",
      accessToken: "access-tok",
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

  test("a non-JSON application/json success with masked tools fails typed internal_error", async () => {
    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw753");

    let maskedName = "";
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const outbound = JSON.parse(String(init?.body)) as { tools?: Array<{ name?: string }> };
      maskedName = outbound.tools?.[0]?.name ?? "";
      return new Response("<html>the gateway mangled this body</html>", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    // The lookup was genuinely pending: the outbound tool name was masked.
    expect(maskedName).toBeTruthy();
    expect(maskedName).not.toBe("search_docs");

    // The unparseable success is never served un-remapped; it fails typed.
    expect(response.status).toBe(500);
    const payload = await response.json() as { error?: { type?: string; message?: string } };
    expect(payload.error?.type).toBe("internal_error");
    expect(payload.error?.message).toMatch(/reverse-remap/i);
  });

  test("a non-JSON application/json response with no pending lookup passes through untouched (boundary stays)", async () => {
    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw753");

    globalThis.fetch = vi.fn(
      async () => new Response("<html>the gateway mangled this body</html>", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    // An array body short-circuits the transform: no tool masking, no
    // pending lookup, nothing to strand - the upstream body passes through.
    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[]",
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<html>the gateway mangled this body</html>");
  });

  test("a healthy masked-tool response still reverse-maps (boundary stays)", async () => {
    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw753");

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const outbound = JSON.parse(String(init?.body)) as { tools: Array<{ name?: string }> };
      const maskedName = outbound.tools[0]?.name ?? "tool_fallback";

      return new Response(JSON.stringify({
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: maskedName,
            input: { q: "docs" },
          },
        ],
      }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: [{ type: "tool_use", name: "search_docs", input: { q: "docs" } }] },
        ],
      }),
    });

    expect(response.status).toBe(200);
    const parsed = await response.json() as { content: Array<{ name?: string }> };
    expect(parsed.content[0]?.name).toBe("search_docs");
  });
});

describe("B-W7-125: a lost observed-tool inventory update surfaces typed - the best-effort nature stays", () => {
  let originalFetch: typeof globalThis.fetch;
  let cleanup: () => Promise<void>;
  let store: AccountStore;
  let client: ReturnType<typeof createMockClient>;

  const OBSERVED_TOOL_FILE = "anthropic-observed-tools.json";

  function hasWarnLog(
    logs: Array<{ service: string; level: string; message: string }>,
    pattern: RegExp,
  ): boolean {
    return logs.some((entry) => entry.level === "warn" && pattern.test(entry.message));
  }

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    store = new AccountStore();
    client = createMockClient();
    await store.addAccount({
      uuid: "acct-bw7125",
      refreshToken: "refresh-tok",
      accessToken: "access-tok",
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

  it("a failing inventory write logs a typed warn naming the lost observation while the request still proceeds", async () => {
    // Force the inventory write to fail: a DIRECTORY occupies the
    // observed-tools path, so fs.writeFile rejects with EISDIR.
    const envDir = process.env.OPENCODE_CONFIG_DIR;
    expect(envDir).toBeTruthy();
    await mkdir(join(envDir!, OBSERVED_TOOL_FILE));

    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw7125");

    globalThis.fetch = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    // The observation stays best-effort: the request itself never breaks.
    expect(response.status).toBe(200);

    // ... but the lost observation surfaces typed, naming what was lost.
    await vi.waitFor(
      async () => {
        expect(hasWarnLog(client.logs, /observed-tool inventory update failed/i)).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    const entry = client.logs.find(
      (candidate) => candidate.level === "warn" && /observed-tool inventory update failed/i.test(candidate.message),
    );
    expect(entry?.message).toContain("search_docs");
  });

  it("a healthy observation logs no warn (no over-tightening)", async () => {
    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw7125");

    globalThis.fetch = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    expect(response.status).toBe(200);
    // Give the fire-and-forget observation a chance to (wrongly) log.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hasWarnLog(client.logs, /observed-tool/i)).toBe(false);
  });

  it("when the client log channel itself is down, the lost report escalates to stderr instead of vanishing", async () => {
    const envDir = process.env.OPENCODE_CONFIG_DIR;
    await mkdir(join(envDir!, OBSERVED_TOOL_FILE));

    // The log channel itself is down: every client.app.log delivery rejects,
    // so the observation-loss report must escalate to stderr - never vanish.
    vi.spyOn(client.app, "log").mockRejectedValue(new Error("log transport down"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw7125");

    globalThis.fetch = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        tools: [{ name: "search_docs", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "hello" }],
      }),
    });

    expect(response.status).toBe(200);
    // The observation loss and the log-delivery loss both surface on stderr -
    // the terminal channel that cannot fail.
    await vi.waitFor(
      async () => {
        expect(consoleErrorSpy.mock.calls.some((args) =>
          args.some((arg) => typeof arg === "string" && /client log delivery failed/i.test(arg)),
        )).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    const escalated = consoleErrorSpy.mock.calls
      .map((args) => args.filter((arg) => typeof arg === "string").join(" "))
      .find((text) => /client log delivery failed/i.test(text));
    expect(escalated).toMatch(/observed-tool/i);
    expect(escalated).toMatch(/search_docs/);
  });
});

describe("B-W7-125: an undeliverable persistence-failure report escalates to stderr - the delivery failure never vanishes on top of the loss", () => {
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
      uuid: "acct-bw7125b",
      refreshToken: "refresh-tok",
      accessToken: "expired-access",
      expiresAt: Date.now() - 1_000,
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

  it("a persistence failure whose error report cannot be delivered surfaces on stderr while the request proceeds", async () => {
    vi.spyOn(anthropicOAuth, "refreshWithOAuth").mockResolvedValue({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    // The persistence fails (B-W7-50) AND the log channel is down
    // (B-W7-125): the undeliverable report escalates to stderr.
    vi.spyOn(client.auth, "set").mockRejectedValue(new Error("auth store write refused"));
    vi.spyOn(client.app, "log").mockRejectedValue(new Error("log transport down"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw7125b");

    globalThis.fetch = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: "{}",
    });

    // The request still proceeds with the fresh token ...
    expect(response.status).toBe(200);

    // ... and the lost report surfaces on stderr, naming the loss and cause.
    await vi.waitFor(
      async () => {
        expect(consoleErrorSpy.mock.calls.some((args) =>
          args.some((arg) => typeof arg === "string" && /client log delivery failed/i.test(arg)),
        )).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    const escalated = consoleErrorSpy.mock.calls
      .map((args) => args.filter((arg) => typeof arg === "string").join(" "))
      .find((text) => /client log delivery failed/i.test(text));
    expect(escalated).toMatch(/acct-bw7125b/);
    expect(escalated).toMatch(/persist/i);
    expect(escalated).toMatch(/log transport down/);
  });

  it("a deliverable persistence-failure report logs through the client channel with no stderr escalation", async () => {
    vi.spyOn(anthropicOAuth, "refreshWithOAuth").mockResolvedValue({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    vi.spyOn(client.auth, "set").mockRejectedValue(new Error("auth store write refused"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const factory = new AccountRuntimeFactory(store, client);
    const runtime = await factory.getRuntime("acct-bw7125b");

    globalThis.fetch = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;

    const response = await runtime.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: "{}",
    });

    expect(response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Delivery works: the error report goes through the client channel ...
    const entry = client.logs.find((candidate) => candidate.level === "error" && /persist/i.test(candidate.message));
    expect(entry?.message).toContain("acct-bw7125b");
    // ... and stderr stays quiet.
    expect(consoleErrorSpy.mock.calls.some((args) =>
      args.some((arg) => typeof arg === "string" && /client log delivery failed/i.test(arg)),
    )).toBe(false);
  });
});
