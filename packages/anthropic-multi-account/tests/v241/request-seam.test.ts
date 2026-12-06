import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMockClient, createV241Ctx, readStorageFile, setupTestEnv, waitForStorage } from "../helpers";
import { CorruptStorageError } from "opencode-multi-account-core";
import { AccountStore } from "../../src/accounts/store";
import {
  FALLBACK,
  resetOAuthConfigDetectionForTest,
  setOAuthConfigDetectionOverridesForTest,
} from "../../src/claude-code/oauth-config/detect";
import { ACCOUNTS_FILENAME } from "../../src/shared/constants";
import type { HttpResponseEvent, ModelRequestEvent } from "../../src/v241/types";

// 2.4.x contract (opencode-plugin/plugin/src/promise/registration.ts + core
// src/session/model-request.ts): the "model.request" hook's FINAL `event.headers`
// become the request headers, so the adapter must preserve base keys it does not
// own. Both session hooks are registered with `{ providerID: "anthropic" }` like the
// built-in claude provider does (core src/plugin/provider/claude-agent/session.ts).

describe("registerRequestSeam", () => {
  test("registers model.request and http.response hooks filtered to the anthropic provider", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => null,
      rotateOnFailure: async () => {},
      buildHeaders: () => ({}),
    });

    expect(sessionHookCalls.map((call) => call.name).sort()).toEqual(["http.response", "model.request"]);
    for (const call of sessionHookCalls) {
      expect(call.options).toEqual({ providerID: "anthropic" });
    }
  });

  test("model.request handler injects Authorization, fork headers, and preserves base headers", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => "fixture-access-token",
      rotateOnFailure: async () => {},
      buildHeaders: () => ({ "x-fork-static": "fixture-static", "anthropic-beta": "fixture-beta" }),
    });

    const handler = sessionHookCalls.find((call) => call.name === "model.request")!.callback;
    const event = {
      sessionID: "s-1",
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude-x" },
      kind: "primary",
      headers: { "x-base": "keep-me", authorization: "stale-key" },
    } as ModelRequestEvent;

    await handler(event as never);

    expect(event.headers.authorization).toBe("Bearer fixture-access-token");
    expect(event.headers["anthropic-beta"]).toBe("fixture-beta");
    expect(event.headers["x-fork-static"]).toBe("fixture-static");
    expect(event.headers["x-base"]).toBe("keep-me"); // base keys the fork does not own survive
  });

  test("model.request handler leaves headers untouched when the pool has no active account", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => null,
      rotateOnFailure: async () => {},
      buildHeaders: () => ({ "x-fork": "would-leak" }),
    });

    const handler = sessionHookCalls.find((call) => call.name === "model.request")!.callback;
    const event = {
      sessionID: "s-1",
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude-x" },
      kind: "primary",
      headers: { "x-base": "keep-me" },
    } as ModelRequestEvent;

    await handler(event as never);

    expect(event.headers).toEqual({ "x-base": "keep-me" });
  });

  test("model.request handler removes x-api-key when injecting the Bearer token (case-insensitive)", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => "fixture-access-token",
      rotateOnFailure: async () => {},
      buildHeaders: () => ({}),
    });

    const handler = sessionHookCalls.find((call) => call.name === "model.request")!.callback;
    const event = {
      sessionID: "s-1",
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude-x" },
      kind: "primary",
      headers: { "X-Api-Key": "fixture-api-key", "x-base": "keep-me" },
    } as ModelRequestEvent;

    await handler(event as never);

    // Bearer and API-key auth must never travel together.
    const apiKeyKeys = Object.keys(event.headers).filter((key) => key.toLowerCase() === "x-api-key");
    expect(apiKeyKeys).toEqual([]);
    expect(event.headers.authorization).toBe("Bearer fixture-access-token");
    expect(event.headers["x-base"]).toBe("keep-me");
  });

  test("fork headers override case-variant existing keys instead of duplicating them", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => "fixture-access-token",
      rotateOnFailure: async () => {},
      buildHeaders: () => ({ "user-agent": "fork-ua", "x-fork-static": "fixture-static" }),
    });

    const handler = sessionHookCalls.find((call) => call.name === "model.request")!.callback;
    const event = {
      sessionID: "s-1",
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude-x" },
      kind: "primary",
      headers: { "User-Agent": "base-ua", "user-agent": "duplicate-ua" },
    } as ModelRequestEvent;

    await handler(event as never);

    // Exactly one case-variant key survives per fork-owned header.
    const uaKeys = Object.keys(event.headers).filter((key) => key.toLowerCase() === "user-agent");
    expect(uaKeys).toEqual(["user-agent"]);
    expect(event.headers["user-agent"]).toBe("fork-ua");
    expect(event.headers["x-fork-static"]).toBe("fixture-static");
  });

  test("http.response handler triggers rotation on 401 and 429 only", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();
    const rotateOnFailure = vi.fn(async (_status: number): Promise<void> => {});

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => null,
      rotateOnFailure,
    });

    const handler = sessionHookCalls.find((call) => call.name === "http.response")!.callback;
    const makeEvent = (status: number) =>
      ({
        sessionID: "s-1",
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-x" },
        kind: "primary",
        request: new Request("https://fixture.example/v1/messages"),
        response: new Response(null, { status }),
      }) as HttpResponseEvent;

    await handler(makeEvent(401) as never);
    await handler(makeEvent(429) as never);
    await handler(makeEvent(200) as never);

    expect(rotateOnFailure).toHaveBeenCalledTimes(2);
    expect(rotateOnFailure.mock.calls[0]![0]).toBe(401);
    expect(rotateOnFailure.mock.calls[1]![0]).toBe(429);
  });
});

describe("createPoolAccessors (default wiring against the real pool store)", () => {
  async function seedPoolStore() {
    const store = new AccountStore();
    const base = {
      planTier: "",
      addedAt: 1,
      lastUsed: 1,
      enabled: true,
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    };
    await store.addAccount({ ...base, uuid: "uuid-1", email: "one@example.com", refreshToken: "refresh-1", accessToken: "fixture-access-token", expiresAt: Date.now() + 3_600_000 });
    await store.addAccount({ ...base, uuid: "uuid-2", email: "two@example.com", refreshToken: "refresh-2", accessToken: "fixture-access-token-2", expiresAt: Date.now() + 3_600_000 });
    await store.setActiveUuid("uuid-1");
  }

  test("exposes the active account access token", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedPoolStore();
      const { createPoolAccessors } = await import("../../src/v241/request-seam");

      const accessors = createPoolAccessors({ client: createMockClient() });
      await expect(accessors.getActiveAccessToken()).resolves.toBe("fixture-access-token");
    } finally {
      await testEnv.cleanup();
    }
  });

  test("rotateOnFailure(401) marks the active account unhealthy and swaps the active account", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedPoolStore();
      const { createPoolAccessors } = await import("../../src/v241/request-seam");

      const accessors = createPoolAccessors({ client: createMockClient() });
      await accessors.rotateOnFailure(401);

      const storage = await waitForStorage(testEnv.dir, (current) => current.activeAccountUuid !== "uuid-1");
      const failed = storage.accounts.find((account) => account.uuid === "uuid-1")!;
      expect(failed.consecutiveAuthFailures).toBe(1);
      expect(failed.rateLimitResetAt).toBeGreaterThan(Date.now());
      expect(storage.activeAccountUuid).toBe("uuid-2");
    } finally {
      await testEnv.cleanup();
    }
  });
});

describe("createPoolAccessors - rotateOnFailure outcomes", () => {
  async function seedTwoAccountPool() {
    const store = new AccountStore();
    const base = {
      planTier: "",
      addedAt: 1,
      lastUsed: 1,
      enabled: true,
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    };
    await store.addAccount({ ...base, uuid: "uuid-1", email: "one@example.com", refreshToken: "refresh-1", accessToken: "fixture-access-token", expiresAt: Date.now() + 3_600_000 });
    await store.addAccount({ ...base, uuid: "uuid-2", email: "two@example.com", refreshToken: "refresh-2", accessToken: "fixture-access-token-2", expiresAt: Date.now() + 3_600_000 });
    await store.setActiveUuid("uuid-1");
  }

  test("rotateOnFailure(429) rate-limits the active account and swaps without counting an auth failure", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedTwoAccountPool();
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const client = createMockClient();

      await createPoolAccessors({ client }).rotateOnFailure(429);

      const storage = await waitForStorage(testEnv.dir, (current) => current.activeAccountUuid !== "uuid-1");
      const limited = storage.accounts.find((account) => account.uuid === "uuid-1")!;
      expect(limited.rateLimitResetAt).toBeGreaterThan(Date.now());
      expect(limited.consecutiveAuthFailures).toBe(0);
      expect(storage.activeAccountUuid).toBe("uuid-2");
      expect(client.logs).toHaveLength(0);
    } finally {
      await testEnv.cleanup();
    }
  });

  test("rotateOnFailure with a status that is neither 401 nor 429 changes nothing", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedTwoAccountPool();
      const before = await readStorageFile(testEnv.dir);
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const client = createMockClient();

      await createPoolAccessors({ client }).rotateOnFailure(500);

      expect(await readStorageFile(testEnv.dir)).toEqual(before);
      expect(client.logs).toHaveLength(0);
    } finally {
      await testEnv.cleanup();
    }
  });

  test.each([401, 429])("rotateOnFailure(%i) with no active account warns that no rotation happened", async (status) => {
    const testEnv = await setupTestEnv();
    try {
      // An empty pool: no account is active, so there is nothing to mark or swap.
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const client = createMockClient();

      await createPoolAccessors({ client }).rotateOnFailure(status);

      expect(client.logs).toHaveLength(1);
      const entry = client.logs[0]!;
      expect(entry.level).toBe("warn");
      expect(entry.message).toContain(String(status));
      expect(entry.message).toMatch(/no active account/i);
      expect(entry.message).toMatch(/no rotation happened/i);
      expect(entry.extra).toMatchObject({ status });
      await expect(readStorageFile(testEnv.dir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await testEnv.cleanup();
    }
  });
});

describe("createPoolAccessors - auth-disabled pool (FIX 3, #2870)", () => {
  test("getActiveAccessToken returns null when the active account is auth-disabled (API-key fallback preserved)", async () => {
    const testEnv = await setupTestEnv();
    try {
      const store = new AccountStore();
      await store.addAccount({
        planTier: "", addedAt: 1, lastUsed: 1, enabled: true, consecutiveAuthFailures: 0,
        uuid: "uuid-dead", email: "dead@example.com", refreshToken: "refresh-dead",
        accessToken: "fixture-dead-token", expiresAt: Date.now() + 3_600_000, isAuthDisabled: true,
      });
      await store.setActiveUuid("uuid-dead");
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });
      await expect(accessors.getActiveAccessToken()).resolves.toBeNull();
    } finally {
      await testEnv.cleanup();
    }
  });
});

describe("model.request - case-variant authorization replacement (FIX 6, #2870)", () => {
  test("an uppercase base Authorization is replaced, not duplicated", async () => {
    const { createModelRequestHandler } = await import("../../src/v241/request-seam");
    const handler = createModelRequestHandler({
      getActiveAccessToken: async () => "fixture-access-token",
      buildHeaders: () => ({ "anthropic-beta": "oauth-2025-04-20" }),
    });
    const headers: Record<string, string> = {
      Authorization: "Bearer base-token",
      "User-Agent": "base-agent",
    };
    await handler({ model: { providerID: "anthropic", modelID: "claude-x" }, headers } as never);
    const keys = Object.keys(headers);
    expect(keys.filter((k) => k.toLowerCase() === "authorization")).toEqual(["authorization"]);
    expect(headers.authorization).toBe("Bearer fixture-access-token");
  });
});

describe("model.request - provider and base URL gating (the Bearer token never leaves the anthropic lane)", () => {
  const ALLOWED_BASE_API_URL = "https://api.fixture-anthropic.example";

  function makeEvent(overrides: Partial<ModelRequestEvent>): ModelRequestEvent {
    return {
      sessionID: "s-1",
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude-x" },
      kind: "primary",
      headers: { "x-base": "keep-me", "x-api-key": "base-key" },
      ...overrides,
    };
  }

  async function makeHandler() {
    const { createModelRequestHandler } = await import("../../src/v241/request-seam");
    const getActiveAccessToken = vi.fn(async () => "fixture-access-token");
    const handler = createModelRequestHandler({
      getActiveAccessToken,
      buildHeaders: () => ({ "anthropic-beta": "fixture-beta" }),
      resolveBaseApiUrl: async () => ALLOWED_BASE_API_URL,
    });
    return { handler, getActiveAccessToken };
  }

  test.each([
    ["another provider", { model: { providerID: "openai", modelID: "gpt-x" } }],
    ["a foreign base URL", { baseURL: "https://evil.example/v1" }],
    ["a look-alike host that merely contains the anthropic host", { baseURL: `${ALLOWED_BASE_API_URL}.evil.example/v1` }],
    ["a malformed base URL", { baseURL: "not a url" }],
    ["the same host over http (scheme downgrade)", { baseURL: `${ALLOWED_BASE_API_URL.replace("https:", "http:")}/v1` }],
    ["the same host on an alternate port", { baseURL: `${ALLOWED_BASE_API_URL}:8443/v1` }],
    ["userinfo that makes the anthropic host a credential and another host the target", { baseURL: `${ALLOWED_BASE_API_URL}@evil.example/v1` }],
    ["the anthropic host with a trailing dot", { baseURL: `${ALLOWED_BASE_API_URL}./v1` }],
    ["a punycode homograph of the anthropic host (Cyrillic a)", { baseURL: ALLOWED_BASE_API_URL.replace("https://a", "https://\u0430") + "/v1" }],
    ["an alternate scheme with the same host", { baseURL: ALLOWED_BASE_API_URL.replace("https:", "wss:") }],
  ] as Array<[string, Partial<ModelRequestEvent>]>)("does not touch headers or fetch a token for %s", async (_label, overrides) => {
    const { handler, getActiveAccessToken } = await makeHandler();
    const event = makeEvent(overrides);
    const before = { ...event.headers };

    await handler(event);

    expect(event.headers).toEqual(before);
    expect(getActiveAccessToken).not.toHaveBeenCalled();
  });

  test.each([
    ["no base URL", undefined],
    ["the anthropic origin base URL with a path", `${ALLOWED_BASE_API_URL}/v1`],
    ["the anthropic origin base URL without a path", ALLOWED_BASE_API_URL],
    ["the anthropic origin with the explicit default https port", `${ALLOWED_BASE_API_URL}:443/v1`],
  ])("injects the Bearer token for %s", async (_label, baseURL) => {
    const { handler } = await makeHandler();
    const event = makeEvent({ baseURL });

    await handler(event);

    expect(event.headers.authorization).toBe("Bearer fixture-access-token");
    expect(event.headers["anthropic-beta"]).toBe("fixture-beta");
    expect(Object.keys(event.headers).filter((key) => key.toLowerCase() === "x-api-key")).toEqual([]);
  });

  test("the default trusted origin comes from the detected OAuth config's baseApiUrl", async () => {
    const env = await setupTestEnv();
    resetOAuthConfigDetectionForTest();
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
    try {
      const { createModelRequestHandler } = await import("../../src/v241/request-seam");
      const handler = createModelRequestHandler({
        getActiveAccessToken: async () => "fixture-access-token",
        buildHeaders: () => ({}),
      });
      const detectedOrigin = new URL(FALLBACK.baseApiUrl).origin;

      const accepted = makeEvent({ baseURL: `${detectedOrigin}/v1` });
      await handler(accepted);
      expect(accepted.headers.authorization).toBe("Bearer fixture-access-token");

      const rejected = makeEvent({ baseURL: "https://evil.example/v1" });
      await handler(rejected);
      expect(rejected.headers.authorization).toBeUndefined();
    } finally {
      setOAuthConfigDetectionOverridesForTest(null);
      resetOAuthConfigDetectionForTest();
      await env.cleanup();
    }
  });

  test.each([
    ["an unparsable", "not a url", /not a valid URL/],
    ["a non-https (http)", "http://api.fixture-anthropic.example", /must use https/],
    ["a non-https (ws)", "ws://api.fixture-anthropic.example", /must use https/],
  ])("%s detected baseApiUrl fails typed instead of trusting any origin", async (_label, configured, detail) => {
    const { createModelRequestHandler } = await import("../../src/v241/request-seam");
    const { HostContractError } = await import("../../src/v241/errors");
    const getActiveAccessToken = vi.fn(async () => "fixture-access-token");
    const handler = createModelRequestHandler({
      getActiveAccessToken,
      resolveBaseApiUrl: async () => configured,
    });
    const event = makeEvent({ baseURL: "https://x.example" });
    const before = { ...event.headers };

    const failure = await handler(event).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(HostContractError);
    const typed = failure as InstanceType<typeof HostContractError>;
    expect(typed.component).toBe("v241 request seam");
    expect(typed.input).toMatch(detail);
    expect(typed.remediation).toMatch(/baseApiUrl/);
    // The error text carries no credential material and never echoes the configured URL.
    expect(typed.message).not.toContain("fixture-access-token");
    expect(typed.message).not.toContain(configured);
    expect(getActiveAccessToken).not.toHaveBeenCalled();
    expect(event.headers).toEqual(before);
  });
});

describe("request seam failure paths surface (never swallowed)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("http.response rejects when the rotation call fails", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();
    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => null,
      rotateOnFailure: async () => {
        throw new Error("rotation store unavailable");
      },
    });
    const handler = sessionHookCalls.find((call) => call.name === "http.response")!.callback;

    await expect(
      handler({
        sessionID: "s-1",
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-x" },
        kind: "primary",
        request: new Request("https://fixture.example/v1/messages"),
        response: new Response(null, { status: 401 }),
      } as HttpResponseEvent as never),
    ).rejects.toThrow("rotation store unavailable");
  });

  test.each([
    ["getActiveAccessToken", (accessors: { getActiveAccessToken: () => Promise<unknown> }) => accessors.getActiveAccessToken()],
    ["rotateOnFailure", (accessors: { rotateOnFailure: (status: number) => Promise<void> }) => accessors.rotateOnFailure(401)],
  ] as const)("%s rejects on a corrupt pool store", async (_name, call) => {
    const env = await setupTestEnv();
    try {
      await fs.writeFile(join(env.dir, ACCOUNTS_FILENAME), "{ this is not json", "utf-8");
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });
      await expect(call(accessors as never)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof CorruptStorageError
          && error.reason === "parse"
          && error.path === join(env.dir, ACCOUNTS_FILENAME),
        "a CorruptStorageError (reason parse) for the pool store path",
      );
    } finally {
      await env.cleanup();
    }
  });

  test("a failed AccountManager.create is not cached: the next call retries and succeeds once the store is repaired", async () => {
    const env = await setupTestEnv();
    try {
      const storePath = join(env.dir, ACCOUNTS_FILENAME);
      await fs.writeFile(storePath, "{ this is not json", "utf-8");
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });
      await expect(accessors.getActiveAccessToken()).rejects.toSatisfy(
        (error: unknown) => error instanceof CorruptStorageError && error.reason === "parse" && error.path === storePath,
        "a CorruptStorageError (reason parse) for the pool store path",
      );

      await fs.rm(storePath);
      const store = new AccountStore();
      await store.addAccount({
        uuid: "uuid-1", email: "one@example.com", planTier: "", refreshToken: "refresh-1",
        accessToken: "fixture-access-token", expiresAt: Date.now() + 3_600_000, addedAt: 1, lastUsed: 1,
        enabled: true, consecutiveAuthFailures: 0, isAuthDisabled: false,
      });
      await store.setActiveUuid("uuid-1");

      await expect(accessors.getActiveAccessToken()).resolves.toBe("fixture-access-token");
    } finally {
      await env.cleanup();
    }
  });
});
