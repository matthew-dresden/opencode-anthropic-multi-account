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
// own. The host's registration filter is EXACT equality on options.providerID
// (core bundled hook dispatch: an undefined options.providerID delivers every
// provider's event to the callback), so serving the anthropic-* instance ids
// (AzDO #3125) registers both hooks WITHOUT a providerID filter and gates the
// served ids handler-side: the base id exactly, instance ids on the
// `anthropic-` dash prefix, nothing else. The origin gate below stays the
// security plane: the pool's Bearer token only ever travels to the trusted
// Anthropic API origin, whatever the provider id says.

describe("registerRequestSeam", () => {
  test("registers model.request and http.response hooks WITHOUT a providerID filter (the handler gates the served ids)", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => null,
      rotateOnFailure: async () => {},
      buildHeaders: () => ({}),
    });

    expect(sessionHookCalls.map((call) => call.name).sort()).toEqual(["http.response", "model.request"]);
    for (const call of sessionHookCalls) {
      expect(call.options).toBeUndefined();
    }
  });

  test("a foreign-provider model.request event reaches the handler, which must gate it itself", async () => {
    // The host delivers EVERY provider's event to an unfiltered registration:
    // this drives a foreign event through the model.request handler and proves
    // the handler (not a host filter) keeps foreign lanes out of the seam.
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();
    const getActiveAccessToken = vi.fn(async () => "fixture-access-token");

    await registerRequestSeam(ctx, {
      getActiveAccessToken,
      rotateOnFailure: async () => {},
      buildHeaders: () => ({}),
    });

    for (const call of sessionHookCalls) {
      expect(call.options).toBeUndefined();
    }

    const handler = sessionHookCalls.find((call) => call.name === "model.request")!.callback;
    const event = {
      sessionID: "s-1",
      agent: "build",
      model: { providerID: "openai", modelID: "gpt-x" },
      kind: "primary",
      headers: { "x-base": "keep-me" },
    } as ModelRequestEvent;

    await handler(event as never);

    expect(event.headers).toEqual({ "x-base": "keep-me" });
    expect(getActiveAccessToken).not.toHaveBeenCalled();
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

  test("http.response handler triggers rotation on 401 and 429 only, naming the provider id and session", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();
    const rotateOnFailure = vi.fn(async (_providerID: string, _status: number, _sessionID: string): Promise<void> => {});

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
    expect(rotateOnFailure.mock.calls[0]![0]).toBe("anthropic");
    expect(rotateOnFailure.mock.calls[0]![1]).toBe(401);
    expect(rotateOnFailure.mock.calls[0]![2]).toBe("s-1");
    expect(rotateOnFailure.mock.calls[1]![0]).toBe("anthropic");
    expect(rotateOnFailure.mock.calls[1]![1]).toBe(429);
    expect(rotateOnFailure.mock.calls[1]![2]).toBe("s-1");
  });

  test("http.response rotation covers anthropic-* instance ids with the id and session forwarded", async () => {
    const { registerRequestSeam } = await import("../../src/v241/request-seam");
    const { ctx, sessionHookCalls } = createV241Ctx();
    const rotateOnFailure = vi.fn(async (_providerID: string, _status: number, _sessionID: string): Promise<void> => {});

    await registerRequestSeam(ctx, {
      getActiveAccessToken: async () => null,
      rotateOnFailure,
    });

    const handler = sessionHookCalls.find((call) => call.name === "http.response")!.callback;
    const makeEvent = (providerID: string, status: number) =>
      ({
        sessionID: "s-9",
        agent: "build",
        model: { providerID, modelID: "claude-x" },
        kind: "primary",
        request: new Request("https://fixture.example/v1/messages"),
        response: new Response(null, { status }),
      }) as HttpResponseEvent;

    await handler(makeEvent("anthropic-pool-a", 429) as never);
    await handler(makeEvent("openai", 429) as never);
    await handler(makeEvent("not-anthropic", 429) as never);

    expect(rotateOnFailure).toHaveBeenCalledTimes(1);
    expect(rotateOnFailure.mock.calls[0]![0]).toBe("anthropic-pool-a");
    expect(rotateOnFailure.mock.calls[0]![1]).toBe(429);
    expect(rotateOnFailure.mock.calls[0]![2]).toBe("s-9");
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
      await expect(accessors.getActiveAccessToken("anthropic", "s-1")).resolves.toBe("fixture-access-token");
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
      await accessors.rotateOnFailure("anthropic", 401, "s-1");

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

      await createPoolAccessors({ client }).rotateOnFailure("anthropic", 429, "s-1");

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

      await createPoolAccessors({ client }).rotateOnFailure("anthropic", 500, "s-1");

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

      await createPoolAccessors({ client }).rotateOnFailure("anthropic", status, "s-1");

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

describe("createPoolAccessors - the per-instance pool binding (AzDO #3125)", () => {
  // The rendered pool document (docs/properties.md "The anthropic pool mode"):
  // one pool per declaring instance, the name the instance's effective id, the
  // members the declared account ids. uuid-1/uuid-2 form anthropic-pool-a;
  // uuid-b1 stays OUTSIDE every pool and is the global default active account,
  // so every assertion can tell default-pool serving from bound-pool serving.
  async function seedBoundPoolStore() {
    const store = new AccountStore();
    const base = {
      planTier: "",
      addedAt: 1,
      lastUsed: 1,
      enabled: true,
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    };
    await store.addAccount({ ...base, uuid: "uuid-1", email: "one@example.com", refreshToken: "refresh-1", accessToken: "token-a1", expiresAt: Date.now() + 3_600_000 });
    await store.addAccount({ ...base, uuid: "uuid-2", email: "two@example.com", refreshToken: "refresh-2", accessToken: "token-a2", expiresAt: Date.now() + 3_600_000 });
    await store.addAccount({ ...base, uuid: "uuid-b1", email: "bee@example.com", refreshToken: "refresh-b1", accessToken: "token-b1", expiresAt: Date.now() + 3_600_000 });
    await store.setActiveUuid("uuid-b1");
  }

  async function writePoolsDocument(dir: string, document: Record<string, unknown>): Promise<void> {
    await fs.writeFile(join(dir, "multiauth-pools.json"), `${JSON.stringify(document, null, 2)}\n`, "utf-8");
  }

  test("a bound instance id draws its Bearer from its own pool's members, never the default account", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedBoundPoolStore();
      await writePoolsDocument(testEnv.dir, {
        pools: [
          { name: "anthropic-pool-a", baseProvider: "anthropic", members: ["uuid-1", "uuid-2"], enabled: true },
        ],
        chains: [],
      });
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });

      await expect(accessors.getActiveAccessToken("anthropic-pool-a", "s-1")).resolves.toBe("token-a1");
    } finally {
      await testEnv.cleanup();
    }
  });

  test("sessions stick to their served member while other sessions round-robin", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedBoundPoolStore();
      await writePoolsDocument(testEnv.dir, {
        pools: [
          { name: "anthropic-pool-a", baseProvider: "anthropic", members: ["uuid-1", "uuid-2"], enabled: true },
        ],
        chains: [],
      });
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });

      // Two consecutive calls for the SAME session before any other session:
      // stickiness serves a1 twice; pure round-robin would alternate a1,a2.
      const first = await accessors.getActiveAccessToken("anthropic-pool-a", "s-1");
      const stickyRepeat = await accessors.getActiveAccessToken("anthropic-pool-a", "s-1");
      expect(first).toBe("token-a1");
      expect(stickyRepeat).toBe("token-a1");

      const otherSession = await accessors.getActiveAccessToken("anthropic-pool-a", "s-2");
      expect(otherSession).toBe("token-a2");
      // Sticky: the same sessions keep their members.
      await expect(accessors.getActiveAccessToken("anthropic-pool-a", "s-1")).resolves.toBe("token-a1");
      await expect(accessors.getActiveAccessToken("anthropic-pool-a", "s-2")).resolves.toBe("token-a2");
    } finally {
      await testEnv.cleanup();
    }
  });

  test("the unbound base id keeps riding the default pool's active account", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedBoundPoolStore();
      await writePoolsDocument(testEnv.dir, {
        pools: [
          { name: "anthropic-pool-a", baseProvider: "anthropic", members: ["uuid-1", "uuid-2"], enabled: true },
        ],
        chains: [],
      });
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });

      // The default active is uuid-b1 (outside every pool): the base lane is untouched.
      await expect(accessors.getActiveAccessToken("anthropic", "s-1")).resolves.toBe("token-b1");
      // An instance id with no pool block rides the default pool too (the estate's
      // mode: pool with no pool block stance).
      await expect(accessors.getActiveAccessToken("anthropic-no-pool-block", "s-1")).resolves.toBe("token-b1");
    } finally {
      await testEnv.cleanup();
    }
  });

  test("rotateOnFailure on a bound instance marks the SERVED member and moves the session within the pool", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedBoundPoolStore();
      await writePoolsDocument(testEnv.dir, {
        pools: [
          { name: "anthropic-pool-a", baseProvider: "anthropic", members: ["uuid-1", "uuid-2"], enabled: true },
        ],
        chains: [],
      });
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });

      const served = await accessors.getActiveAccessToken("anthropic-pool-a", "s-1");
      expect(served).toBe("token-a1");
      await accessors.rotateOnFailure("anthropic-pool-a", 429, "s-1");

      const storage = await readStorageFile(testEnv.dir);
      const failed = storage.accounts.find((account) => account.uuid === "uuid-1")!;
      expect(failed.rateLimitResetAt).toBeGreaterThan(Date.now());
      // The default lane did not move: rotation stayed inside the instance's pool.
      expect(storage.activeAccountUuid).toBe("uuid-b1");
      // The session now draws from the pool's other member.
      await expect(accessors.getActiveAccessToken("anthropic-pool-a", "s-1")).resolves.toBe("token-a2");
    } finally {
      await testEnv.cleanup();
    }
  });

  test("a 401 on a bound instance counts an auth failure on the served member, not the default account", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedBoundPoolStore();
      await writePoolsDocument(testEnv.dir, {
        pools: [
          { name: "anthropic-pool-a", baseProvider: "anthropic", members: ["uuid-1", "uuid-2"], enabled: true },
        ],
        chains: [],
      });
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });

      await accessors.getActiveAccessToken("anthropic-pool-a", "s-1");
      await accessors.rotateOnFailure("anthropic-pool-a", 401, "s-1");

      const storage = await readStorageFile(testEnv.dir);
      const failed = storage.accounts.find((account) => account.uuid === "uuid-1")!;
      const untouched = storage.accounts.find((account) => account.uuid === "uuid-b1")!;
      expect(failed.consecutiveAuthFailures).toBe(1);
      expect(untouched.consecutiveAuthFailures).toBe(0);
    } finally {
      await testEnv.cleanup();
    }
  });

  test("rotateOnFailure on a bound instance with no served member warns that no rotation happened", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedBoundPoolStore();
      await writePoolsDocument(testEnv.dir, {
        pools: [
          { name: "anthropic-pool-empty", baseProvider: "anthropic", members: ["uuid-absent"], enabled: true },
        ],
        chains: [],
      });
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const client = createMockClient();
      const accessors = createPoolAccessors({ client });

      await accessors.rotateOnFailure("anthropic-pool-empty", 429, "s-1");

      expect(client.logs).toHaveLength(1);
      const entry = client.logs[0]!;
      expect(entry.level).toBe("warn");
      expect(entry.message).toMatch(/no rotation happened/i);
      expect(entry.extra).toMatchObject({ status: 429, providerID: "anthropic-pool-empty" });
    } finally {
      await testEnv.cleanup();
    }
  });

  test("a named-but-disabled pool does not bind: the instance falls to the default pool serving", async () => {
    const testEnv = await setupTestEnv();
    try {
      await seedBoundPoolStore();
      await writePoolsDocument(testEnv.dir, {
        pools: [
          { name: "anthropic-pool-a", baseProvider: "anthropic", members: ["uuid-1", "uuid-2"], enabled: false },
        ],
        chains: [],
      });
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });

      await expect(accessors.getActiveAccessToken("anthropic-pool-a", "s-1")).resolves.toBe("token-b1");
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
      await expect(accessors.getActiveAccessToken("anthropic", "s-1")).resolves.toBeNull();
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
      rotateOnFailure: async () => {},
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
      rotateOnFailure: async () => {},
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

  test("an anthropic-* instance id serves through the same seam, forwarding the instance id and session to the accessor", async () => {
    const { createModelRequestHandler } = await import("../../src/v241/request-seam");
    const getActiveAccessToken = vi.fn(async () => "fixture-access-token");
    const handler = createModelRequestHandler({
      getActiveAccessToken,
      rotateOnFailure: async () => {},
      buildHeaders: () => ({ "anthropic-beta": "fixture-beta" }),
      resolveBaseApiUrl: async () => ALLOWED_BASE_API_URL,
    });
    const event = makeEvent({
      sessionID: "s-7",
      baseURL: ALLOWED_BASE_API_URL,
      model: { providerID: "anthropic-pool-a", modelID: "claude-x" },
    });

    await handler(event);

    expect(event.headers.authorization).toBe("Bearer fixture-access-token");
    expect(event.headers["anthropic-beta"]).toBe("fixture-beta");
    expect(getActiveAccessToken).toHaveBeenCalledWith("anthropic-pool-a", "s-7");
  });

  test("an instance-id look-alike lacking the dash separator is not this plugin's lane", async () => {
    const { createModelRequestHandler } = await import("../../src/v241/request-seam");
    const getActiveAccessToken = vi.fn(async () => "fixture-access-token");
    const handler = createModelRequestHandler({
      getActiveAccessToken,
      rotateOnFailure: async () => {},
      buildHeaders: () => ({}),
      resolveBaseApiUrl: async () => ALLOWED_BASE_API_URL,
    });
    const event = makeEvent({ baseURL: ALLOWED_BASE_API_URL, model: { providerID: "anthropicpool-a", modelID: "claude-x" } });
    const before = { ...event.headers };

    await handler(event);

    expect(event.headers).toEqual(before);
    expect(getActiveAccessToken).not.toHaveBeenCalled();
  });

  test("the default trusted origin comes from the detected OAuth config's baseApiUrl", async () => {
    const env = await setupTestEnv();
    resetOAuthConfigDetectionForTest();
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
    try {
      const { createModelRequestHandler } = await import("../../src/v241/request-seam");
      const handler = createModelRequestHandler({
        getActiveAccessToken: async () => "fixture-access-token",
        rotateOnFailure: async () => {},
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
      rotateOnFailure: async () => {},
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
    ["getActiveAccessToken", (accessors: { getActiveAccessToken(providerID: string, sessionID: string): Promise<unknown> }) => accessors.getActiveAccessToken("anthropic", "s-1")],
    ["rotateOnFailure", (accessors: { rotateOnFailure(providerID: string, status: number, sessionID: string): Promise<void> }) => accessors.rotateOnFailure("anthropic", 401, "s-1")],
  ] as const)("%s rejects on a corrupt pool store", async (_name, call) => {
    const env = await setupTestEnv();
    try {
      await fs.writeFile(join(env.dir, ACCOUNTS_FILENAME), "{ this is not json", "utf-8");
      const { createPoolAccessors } = await import("../../src/v241/request-seam");
      const accessors = createPoolAccessors({ client: createMockClient() });
      await expect(call(accessors)).rejects.toSatisfy(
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
      await expect(accessors.getActiveAccessToken("anthropic", "s-1")).rejects.toSatisfy(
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

      await expect(accessors.getActiveAccessToken("anthropic", "s-1")).resolves.toBe("fixture-access-token");
    } finally {
      await env.cleanup();
    }
  });
});
