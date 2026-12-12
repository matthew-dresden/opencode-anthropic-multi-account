import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { MemoryAccountStore, MemoryRequestLogStore, StickyAccountPool, StickySessionCorruptError } from "@kyoli-gam/core";
import { createCodexChatGPTProvider } from "@kyoli-gam/provider-codex-chatgpt";
import { createGateway } from "../src";


// B-W7-11 migration: the admin API is disabled without a configured token,
// so the admin-functionality rows configure one and stamp it on every
// admin request. The auth-guard rows below keep their own explicit tokens.
const ADMIN_TOKEN = "test-admin";
function adminRequest(path: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${ADMIN_TOKEN}`);
  return new Request(`http://127.0.0.1:2021${path}`, { ...init, headers });
}

describe("admin accounts API", () => {
  it("refreshes and returns only a runner-safe Claude credential", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "claude-code",
      kind: "oauth",
      credentials: {
        accessToken: "expired-access",
        refreshToken: "refresh-token",
        expiresAt: Date.now() - 60_000,
      },
    });
    let refreshCalls = 0;
    const gateway = createGateway({
      adminToken: ADMIN_TOKEN,
      accounts,
      providers: [],
      runnerToken: "runner-secret",
      async runnerCredentialRefresh(refreshToken) {
        refreshCalls += 1;
        expect(refreshToken).toBe("refresh-token");
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          accessToken: "fresh-access",
          refreshToken: "rotated-refresh",
          expiresAt: Date.now() + 60 * 60 * 1000,
        };
      },
    });

    const unauthorized = await gateway.fetch(
      new Request("http://127.0.0.1:2021/internal/runner/claude-credential", {
        method: "POST",
      }),
    );
    expect(unauthorized.status).toBe(401);

    const runnerRequest = () => new Request(
      "http://127.0.0.1:2021/internal/runner/claude-credential",
      {
        method: "POST",
        headers: { authorization: "Bearer runner-secret" },
      },
    );
    const [response, concurrentResponse] = await Promise.all([
      gateway.fetch(runnerRequest()),
      gateway.fetch(runnerRequest()),
    ]);
    const [body, concurrentBody] = await Promise.all([
      response.json() as Promise<Record<string, unknown>>,
      concurrentResponse.json() as Promise<Record<string, unknown>>,
    ]);
    const stored = await accounts.get(account.id);

    expect(response.status).toBe(200);
    expect(concurrentResponse.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(concurrentBody).toEqual(body);
    expect(body).toMatchObject({
      accessToken: "fresh-access",
      expiresAt: expect.any(Number),
    });
    expect(body.refreshToken).toBeUndefined();
    expect(stored?.credentials).toMatchObject({
      accessToken: "fresh-access",
      refreshToken: "rotated-refresh",
    });
  });

  it("preserves account metadata updated while a runner credential refresh is in flight", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "claude-code",
      kind: "oauth",
      credentials: {
        accessToken: "expired-access",
        refreshToken: "refresh-token",
        expiresAt: Date.now() - 60_000,
      },
      metadata: { cachedUsageAt: 100, source: "initial" },
    });
    let signalRefreshStarted: (() => void) | undefined;
    let finishRefresh: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      signalRefreshStarted = resolve;
    });
    const refreshFinished = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
      runnerToken: "runner-secret",
      async runnerCredentialRefresh() {
        signalRefreshStarted?.();
        await refreshFinished;
        return {
          accessToken: "fresh-access",
          refreshToken: "rotated-refresh",
          expiresAt: Date.now() + 60 * 60 * 1000,
          email: "fresh@example.test",
        };
      },
    });

    const responsePromise = gateway.fetch(
      new Request("http://127.0.0.1:2021/internal/runner/claude-credential", {
        method: "POST",
        headers: { authorization: "Bearer runner-secret" },
      }),
    );
    await refreshStarted;
    await accounts.update(account.id, {
      metadata: { cachedUsageAt: 200, source: "usage-refresh" },
    });
    finishRefresh?.();

    const response = await responsePromise;
    const stored = await accounts.get(account.id);

    expect(response.status).toBe(200);
    expect(stored?.credentials).toMatchObject({
      accessToken: "fresh-access",
      refreshToken: "rotated-refresh",
    });
    expect(stored?.metadata).toEqual({
      cachedUsageAt: 200,
      source: "usage-refresh",
      email: "fresh@example.test",
    });
  });

  it("adopts concurrent runner reauthentication instead of returning stale refreshed credentials", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "claude-code",
      kind: "oauth",
      credentials: {
        accessToken: "generation-a-access",
        refreshToken: "generation-a-refresh",
        expiresAt: Date.now() - 1,
      },
      metadata: { planTier: "generation-a", owner: "generation-a" },
    });
    let signalRefreshStarted: (() => void) | undefined;
    let finishRefresh: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      signalRefreshStarted = resolve;
    });
    const refreshFinished = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    let refreshCalls = 0;
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
      runnerToken: "runner-secret",
      async runnerCredentialRefresh(refreshToken) {
        refreshCalls += 1;
        expect(refreshToken).toBe("generation-a-refresh");
        signalRefreshStarted?.();
        await refreshFinished;
        return {
          accessToken: "generation-a-refreshed-access",
          refreshToken: "generation-a-refreshed-refresh",
          expiresAt: Date.now() + 60 * 60 * 1000,
          email: "generation-a@example.test",
        };
      },
    });

    try {
      const responsePromise = gateway.fetch(
        new Request("http://127.0.0.1:2021/internal/runner/claude-credential", {
          method: "POST",
          headers: { authorization: "Bearer runner-secret" },
        }),
      );
      await refreshStarted;
      const generationBExpiresAt = Date.now() + 2 * 60 * 60 * 1000;
      await accounts.update(account.id, {
        credentials: {
          accessToken: "generation-b-access",
          refreshToken: "generation-b-refresh",
          expiresAt: generationBExpiresAt,
        },
        metadata: { planTier: "generation-b", owner: "generation-b" },
      });
      finishRefresh?.();

      const response = await responsePromise;
      const body = (await response.json()) as Record<string, unknown>;
      const stored = await accounts.get(account.id);

      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(refreshCalls).toBe(1);
      expect(body).toMatchObject({
        accessToken: "generation-b-access",
        expiresAt: generationBExpiresAt,
        subscriptionType: "generation-b",
      });
      expect(stored?.credentials).toEqual({
        accessToken: "generation-b-access",
        refreshToken: "generation-b-refresh",
        expiresAt: generationBExpiresAt,
      });
      expect(stored?.metadata).toEqual({ planTier: "generation-b", owner: "generation-b" });
    } finally {
      finishRefresh?.();
    }
  });

  it("reuses a runner credential that is not near expiry", async () => {
    const accounts = new MemoryAccountStore();
    const expiresAt = Date.now() + 60 * 60 * 1000;
    await accounts.create({
      provider: "claude-code",
      kind: "oauth",
      credentials: {
        accessToken: "current-access",
        expiresAt,
      },
    });
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
      runnerToken: "runner-secret",
      async runnerCredentialRefresh() {
        throw new Error("refresh should not run");
      },
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/internal/runner/claude-credential", {
        method: "POST",
        headers: { authorization: "Bearer runner-secret" },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      accessToken: "current-access",
      expiresAt,
    });
  });

  it("adopts concurrent reauthentication when reset credential refresh fails", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "codex",
      kind: "oauth",
      credentials: {
        accessToken: "generation-a-access",
        refreshToken: "generation-a-refresh",
        accountId: "generation-a-account",
        expiresAt: Date.now() - 1,
      },
      metadata: { owner: "generation-a" },
    });
    let signalRefreshStarted: (() => void) | undefined;
    let finishRefresh: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      signalRefreshStarted = resolve;
    });
    const refreshFinished = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const gateway = createGateway({
      accounts,
      adminToken: ADMIN_TOKEN,
      providers: [{
        id: "codex",
        displayName: "Codex",
        routes: [],
        async listModels() {
          return [];
        },
        async handleRequest() {
          return new Response(null, { status: 501 });
        },
        async refreshUsage({ account: staleAccount }) {
          expect(staleAccount.credentials.accessToken).toBe("generation-a-access");
          signalRefreshStarted?.();
          await refreshFinished;
          return { ok: false, status: 401, message: "generation A expired" };
        },
      }],
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer generation-b-access");
      expect(headers.get("ChatGPT-Account-Id")).toBe("generation-b-account");
      return Response.json({ available_count: 0, credits: [] });
    };

    try {
      const responsePromise = gateway.fetch(
        adminRequest(`/admin/accounts/${account.id}/codex-reset`),
      );
      await refreshStarted;
      await accounts.update(account.id, {
        credentials: {
          accessToken: "generation-b-access",
          refreshToken: "generation-b-refresh",
          accountId: "generation-b-account",
          expiresAt: Date.now() + 60 * 60 * 1000,
        },
        metadata: { owner: "generation-b" },
      });
      finishRefresh?.();

      const response = await responsePromise;
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        account: { metadata: { owner: "generation-b" } },
        credits: { available_count: 0 },
      });
    } finally {
      finishRefresh?.();
      globalThis.fetch = originalFetch;
    }
  });

  it("persists usage fetched after the Codex provider refreshes an expired credential", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "codex",
      kind: "oauth",
      credentials: {
        accessToken: "expired-access",
        refreshToken: "initial-refresh",
        expiresAt: Date.now() - 1,
      },
    });
    const provider = createCodexChatGPTProvider({
      accounts: new StickyAccountPool(accounts),
      tokenRefresh: async () => ({
        accessToken: "fresh-access",
        refreshToken: "rotated-refresh",
        accountId: "chatgpt-account",
        expiresAt: Date.now() + 60 * 60 * 1000,
      }),
      fetch: async (input: RequestInfo | URL) => {
        expect(String(input)).toBe("https://chatgpt.com/backend-api/wham/usage");
        return Response.json({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 12, reset_after_seconds: 60 },
            secondary_window: { used_percent: 34, reset_after_seconds: 120 },
          },
        });
      },
    });
    const gateway = createGateway({ accounts, providers: [provider], adminToken: ADMIN_TOKEN });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer fresh-access");
      expect(headers.get("ChatGPT-Account-Id")).toBe("chatgpt-account");
      return Response.json({ available_count: 0, credits: [] });
    };

    try {
      const response = await gateway.fetch(
        adminRequest(`/admin/accounts/${account.id}/codex-reset`),
      );

      expect(response.status).toBe(200);
      await expect(accounts.get(account.id)).resolves.toMatchObject({
        credentials: {
          accessToken: "fresh-access",
          refreshToken: "rotated-refresh",
          accountId: "chatgpt-account",
        },
        metadata: {
          planTier: "plus",
          cachedUsageAt: expect.any(Number),
        },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("redeems one Codex reset credit without overwriting concurrent reauthentication", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "codex",
      kind: "oauth",
      name: "Codex reset target",
      credentials: {
        accessToken: "access-token",
        accountId: "chatgpt-account",
        refreshToken: "initial-refresh",
        expiresAt: Date.now() + 60 * 60 * 1000,
      },
      metadata: {
        owner: "initial",
        cachedUsage: {
          five_hour: { utilization: 0, resets_at: "2026-06-17T10:00:00.000Z" },
          seven_day: { utilization: 95, resets_at: "2026-06-18T10:00:00.000Z" },
          seven_day_sonnet: null,
        },
      },
    });
    let signalUsageStarted: (() => void) | undefined;
    let finishUsage: (() => void) | undefined;
    const usageStarted = new Promise<void>((resolve) => {
      signalUsageStarted = resolve;
    });
    const usageFinished = new Promise<void>((resolve) => {
      finishUsage = resolve;
    });
    const gateway = createGateway({
      accounts,
      adminToken: ADMIN_TOKEN,
      providers: [{
        id: "codex",
        displayName: "Codex",
        routes: [],
        async listModels() {
          return [];
        },
        async handleRequest() {
          return new Response(null, { status: 501 });
        },
        async refreshUsage({ account: staleAccount }) {
          signalUsageStarted?.();
          await usageFinished;
          return {
            ok: true,
            credentials: {
              ...staleAccount.credentials,
              accessToken: "usage-access",
            },
            metadata: {
              ...staleAccount.metadata,
              cachedUsage: {
                five_hour: { utilization: 0, resets_at: "2026-06-17T10:00:00.000Z" },
                seven_day: { utilization: 0, resets_at: "2026-06-24T10:00:00.000Z" },
                seven_day_sonnet: null,
              },
              cachedUsageAt: 1781760000000,
            },
          };
        },
      }],
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/wham/rate-limit-reset-credits")) {
        expect(init?.headers).toEqual(expect.objectContaining({
          authorization: "Bearer access-token",
          "ChatGPT-Account-Id": "chatgpt-account",
        }));
        return Response.json({
          available_count: 1,
          credits: [{
            id: "RateLimitResetCredit_test",
            status: "available",
            reset_type: "codex_rate_limits",
          }],
        });
      }
      if (url.endsWith("/wham/rate-limit-reset-credits/consume")) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toMatchObject({
          credit_id: "RateLimitResetCredit_test",
          redeem_request_id: expect.any(String),
        });
        return Response.json({
          code: "reset",
          windows_reset: 1,
          credit: {
            id: "RateLimitResetCredit_test",
            status: "redeemed",
            redeemed_at: "2026-06-17T05:54:29.338356Z",
          },
        });
      }
      return Response.json({ error: { message: `unexpected fetch: ${url}` } }, { status: 500 });
    };

    try {
      const responsePromise = gateway.fetch(
        adminRequest(`/admin/accounts/${account.id}/codex-reset`, {
          method: "POST",
        }),
      );
      await usageStarted;
      await accounts.update(account.id, {
        credentials: {
          accessToken: "generation-b-access",
          refreshToken: "generation-b-refresh",
          accountId: "generation-b-account",
          expiresAt: Date.now() + 2 * 60 * 60 * 1000,
        },
        metadataPatch: { owner: "concurrent" },
      });
      finishUsage?.();
      const response = await responsePromise;
      const body = (await response.json()) as {
        consumed: boolean;
        result: { code: string; windows_reset: number };
        account: { metadata?: Record<string, unknown>; credentials?: unknown };
        usage_refresh: { ok: boolean; message?: string; status?: number };
      };
      const stored = await accounts.get(account.id);

      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.consumed).toBe(true);
      expect(body.result).toMatchObject({ code: "reset", windows_reset: 1 });
      expect(body.usage_refresh).toEqual({
        ok: false,
        message: "Account credentials changed during usage refresh.",
        status: 409,
      });
      expect(body.account.credentials).toBeUndefined();
      expect(body.account.metadata?.cachedUsage).toBeUndefined();
      expect(stored?.credentials).toMatchObject({
        accessToken: "generation-b-access",
        refreshToken: "generation-b-refresh",
        accountId: "generation-b-account",
      });
      expect(stored?.metadata).toMatchObject({
        owner: "concurrent",
      });
      expect(stored?.metadata.cachedUsageAt).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("protects admin routes when an admin token is configured", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });

    const unauthorized = await gateway.fetch(
      new Request("http://127.0.0.1:2021/admin/accounts"),
    );
    expect(unauthorized.status).toBe(401);

    const authorized = await gateway.fetch(
      new Request("http://127.0.0.1:2021/admin/accounts", {
        headers: { authorization: "Bearer admin-secret" },
      }),
    );
    expect(authorized.status).toBe(200);

    const headerAuthorized = await gateway.fetch(
      adminRequest("/admin/accounts", {
        headers: { "x-kyoli-admin-token": "admin-secret" },
      }),
    );
    expect(headerAuthorized.status).toBe(200);
  });

  it("creates, lists, updates, and deletes accounts without exposing credentials", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const createResponse = await gateway.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "codex",
          kind: "oauth",
          name: "Codex test",
          credentials: { refreshToken: "refresh-test" },
          metadata: { plan: "plus" },
        }),
      }),
    );

    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as {
      id: string;
      credentialKeys: string[];
      credentials?: unknown;
    };
    expect(created.credentials).toBeUndefined();
    expect(created.credentialKeys).toEqual(["refreshToken"]);

    const listResponse = await gateway.fetch(
      adminRequest("/admin/accounts"),
    );
    const listed = (await listResponse.json()) as { data: unknown[] };
    expect(listResponse.status).toBe(200);
    expect(listed.data).toHaveLength(1);

    const patchResponse = await gateway.fetch(
      adminRequest(`/admin/accounts/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
    );
    const patched = (await patchResponse.json()) as { enabled: boolean };
    expect(patchResponse.status).toBe(200);
    expect(patched.enabled).toBe(false);

    const deleteResponse = await gateway.fetch(
      adminRequest(`/admin/accounts/${created.id}`, {
        method: "DELETE",
      }),
    );
    expect(deleteResponse.status).toBe(204);
  });

  it("rejects invalid account providers", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "unknown",
          kind: "oauth",
        }),
      }),
    );

    expect(response.status).toBe(400);
  });

  it("rejects removed API provider ids", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "openai",
          kind: "oauth",
        }),
      }),
    );

    expect(response.status).toBe(400);
  });

  it("rejects api-key account kinds", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "codex",
          kind: "api-key",
        }),
      }),
    );

    expect(response.status).toBe(400);
  });

  it("summarizes account status without exposing credentials", async () => {
    const accounts = new MemoryAccountStore();
    const limited = await accounts.create({
      provider: "codex",
      kind: "oauth",
      credentials: { accessToken: "secret-access" },
    });
    await accounts.recordFailure(limited.id, {
      status: 429,
      message: "rate limited",
      rateLimitResetAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const quota = await accounts.create({
      provider: "codex",
      kind: "oauth",
      credentials: { accessToken: "quota-secret" },
    });
    await accounts.recordFailure(quota.id, {
      status: 429,
      message: "quota exceeded",
      rateLimitResetAt: new Date(Date.now() + 60_000).toISOString(),
      failureClass: "quota",
      failureCode: "quota_exceeded",
    });
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      credentials: { accessToken: "ready-secret" },
    });
    await accounts.create({
      provider: "claude-code",
      kind: "oauth",
      credentials: { accessToken: "claude-secret" },
    });
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/accounts/status?provider=codex"),
    );
    const body = (await response.json()) as {
      object: string;
      data: Array<{ provider: string; total: number; ready: number; rate_limited: number; quota_exceeded: number }>;
      ready: Array<{ id: string; provider: string }>;
      rate_limited: Array<{ id: string; provider: string; reset_at: string }>;
      blocked: Array<{ id: string; provider: string }>;
      failed: Array<{ id: string; provider: string }>;
      expired_rate_limits: Array<{ id: string; provider: string }>;
      credentials?: unknown;
    };

    expect(response.status).toBe(200);
    expect(body.object).toBe("account_status");
    expect(body.credentials).toBeUndefined();
    expect(body.data).toEqual([
      expect.objectContaining({
        provider: "codex",
        total: 3,
        ready: 1,
        rate_limited: 1,
        quota_exceeded: 1,
      }),
    ]);
    expect(body.rate_limited).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: limited.id,
        provider: "codex",
      }),
      expect.objectContaining({
        id: quota.id,
        provider: "codex",
      }),
    ]));
    expect(body.ready).toEqual([
      expect.objectContaining({
        provider: "codex",
      }),
    ]);
    expect(body.blocked).toEqual([]);
    expect(body.failed).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: limited.id,
        provider: "codex",
      }),
      expect.objectContaining({
        id: quota.id,
        provider: "codex",
      }),
    ]));
    expect(body.expired_rate_limits).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("serves Codex usage from cached account metadata", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        planType: "plus",
        cachedUsage: {
          five_hour: {
            utilization: "42",
            reset_at: new Date(Date.now() + 60_000).toISOString(),
          },
          seven_day: {
            utilization: "11",
          },
          credits: {
            has_credits: true,
            unlimited: false,
            balance: "10",
          },
        },
      },
    });
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
    const body = await response.json() as {
      object: string;
      plan_type: string;
      rate_limit: { primary_window: { used_percent: number } };
      credits: { balance: string };
      additional_rate_limits: Array<{ quota_key: string }>;
    };

    expect(response.status).toBe(200);
    expect(body.object).toBe("codex.usage");
    expect(body.plan_type).toBe("plus");
    expect(body.rate_limit.primary_window.used_percent).toBe(42);
    expect(body.credits.balance).toBe("10");
    expect(body.additional_rate_limits.map((limit) => limit.quota_key)).toContain("five_hour");
  });

  it("omits a usage window with no readable utilization instead of reporting a healthy 0 (B-W7-139.2)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        planType: "plus",
        cachedUsage: {
          five_hour: { reset_at: new Date(Date.now() + 60_000).toISOString() },
          seven_day: { utilization: "11" },
        },
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as {
        rate_limit?: { primary_window: { used_percent: number } };
        additional_rate_limits: Array<{
          quota_key: string;
          rate_limit: { allowed: boolean; limit_reached: boolean; primary_window: { used_percent: number } };
        }>;
      };

      expect(response.status).toBe(200);
      // Unknown usage is represented as absent, never as healthy.
      expect(body.additional_rate_limits.map((limit) => limit.quota_key)).toEqual(["seven_day"]);
      expect(body.additional_rate_limits[0]?.rate_limit.primary_window.used_percent).toBe(11);
      // five_hour is present but unreadable: the top-level rate_limit is
      // omitted instead of silently describing the seven_day window without a
      // label (AzDO #2968).
      expect(body.rate_limit).toBeUndefined();
      // One error-channel line naming the window key and the unreadable count.
      const lines = errorLog.mock.calls.map((call) => String(call[0]));
      const unreadable = lines.filter((line) => line.includes("five_hour"));
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0]).toContain("no readable utilization");
      expect(unreadable[0]).toContain("1 window ");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("logs an unreadable usage window once per key per process, not on every request (AzDO 2968)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: { five_hour: { reset_at: new Date(Date.now() + 60_000).toISOString() } },
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const first = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      expect(first.status).toBe(200);
      const second = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      expect(second.status).toBe(200);
      const third = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      expect(third.status).toBe(200);

      const lines = errorLog.mock.calls.map((call) => String(call[0]));
      const unreadable = lines.filter((line) => line.includes("five_hour"));
      expect(unreadable).toHaveLength(1);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("surfaces the unreadable-window count when a window mixes readable and unreadable accounts (AzDO 2968)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: { five_hour: { utilization: 40 }, seven_day: { utilization: 70 } },
      },
    });
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: { five_hour: { reset_at: new Date(Date.now() + 60_000).toISOString() } },
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as {
        rate_limit?: { primary_window: { used_percent: number }; unreadable_windows?: number };
        additional_rate_limits: Array<{
          quota_key: string;
          rate_limit: { primary_window: { used_percent: number }; unreadable_windows?: number };
        }>;
      };

      expect(response.status).toBe(200);
      // The readable max still drives allowed/limit_reached, but the count of
      // unreadable windows is surfaced: the max can understate real usage.
      expect(body.rate_limit?.primary_window.used_percent).toBe(40);
      expect(body.rate_limit?.unreadable_windows).toBe(1);
      const fiveHour = body.additional_rate_limits.find((limit) => limit.quota_key === "five_hour");
      expect(fiveHour?.rate_limit.primary_window.used_percent).toBe(40);
      expect(fiveHour?.rate_limit.unreadable_windows).toBe(1);
      const sevenDay = body.additional_rate_limits.find((limit) => limit.quota_key === "seven_day");
      expect(sevenDay?.rate_limit.unreadable_windows).toBeUndefined();
      // A fully-readable window is not a log condition.
      expect(errorLog.mock.calls).toHaveLength(0);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("still falls back to a readable seven_day at the top level only when five_hour is absent entirely (AzDO 2968)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: { seven_day: { utilization: 11 } },
      },
    });
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
    const body = await response.json() as {
      rate_limit?: { primary_window: { used_percent: number } };
      additional_rate_limits: Array<{ quota_key: string }>;
    };

    expect(response.status).toBe(200);
    expect(body.rate_limit?.primary_window.used_percent).toBe(11);
    expect(body.additional_rate_limits.map((limit) => limit.quota_key)).toEqual(["seven_day"]);
  });

  it("does not report the top-level rate limit as healthy when the only window is unreadable (B-W7-139.2)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: { five_hour: { reset_at: new Date(Date.now() + 60_000).toISOString() } },
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as Record<string, unknown>;
      expect(body.rate_limit).toBeUndefined();
      expect(body.additional_rate_limits).toEqual([]);
      expect(JSON.stringify(body)).not.toContain('"allowed":true');
    } finally {
      errorLog.mockRestore();
    }
  });

  it("logs one line naming the key and the count when several accounts' windows are all unreadable (B-W7-139.2)", async () => {
    const accounts = new MemoryAccountStore();
    for (const planType of ["plus", "pro"]) {
      await accounts.create({
        provider: "codex",
        kind: "oauth",
        metadata: {
          planType,
          cachedUsage: { five_hour: { reset_at: new Date(Date.now() + 60_000).toISOString() } },
        },
      });
    }
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as { rate_limit?: unknown; additional_rate_limits: unknown[] };
      expect(body.rate_limit).toBeUndefined();
      expect(body.additional_rate_limits).toEqual([]);
      const lines = errorLog.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("[kyoli-gam/gateway]");
      expect(lines[0]).toContain("five_hour");
      expect(lines[0]).toContain("2 windows ");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("counts windows, not accounts, when an extra account lacks the window entirely (B-W7-139.2)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsage: { five_hour: { reset_at: new Date(Date.now() + 60_000).toISOString() } } },
    });
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsage: { seven_day: { utilization: 5 } } },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      expect(response.status).toBe(200);
      const lines = errorLog.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("five_hour");
      expect(lines[0]).toContain("1 window ");
      expect(lines[0]).not.toContain("2 windows");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("aggregates readable accounts by the maximum and rounds the reported percent (B-W7-139.2 pin)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: {
          five_hour: { utilization: 12.4 },
          seven_day: { utilization: 99.6 },
          seven_day_sonnet: { used_percent: 7.5 },
        },
      },
    });
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: {
          five_hour: { utilization: 33.6 },
          seven_day: { utilization: 20.2 },
        },
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as {
        rate_limit: { primary_window: { used_percent: number } };
        additional_rate_limits: Array<{
          quota_key: string;
          rate_limit: { allowed: boolean; limit_reached: boolean; primary_window: { used_percent: number } };
        }>;
      };
      const byKey = new Map(body.additional_rate_limits.map((limit) => [limit.quota_key, limit.rate_limit]));
      // max(12.4, 33.6) = 33.6 -> 34 (not the min 12, not unrounded 33.6)
      expect(byKey.get("five_hour")?.primary_window.used_percent).toBe(34);
      expect(body.rate_limit.primary_window.used_percent).toBe(34);
      // 99.6 rounds to 100 for display yet is still below the limit: the
      // allowed/limit_reached decision uses the unrounded value.
      expect(byKey.get("seven_day")).toMatchObject({
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 100 },
      });
      expect(byKey.get("seven_day_sonnet")?.primary_window.used_percent).toBe(8);
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("falls the top-level rate_limit through to seven_day when five_hour is absent entirely, and prefers a readable five_hour (B-W7-139.2 pin)", async () => {
    const seed = async (cachedUsage: Record<string, unknown>) => {
      const accounts = new MemoryAccountStore();
      await accounts.create({ provider: "codex", kind: "oauth", metadata: { cachedUsage } });
      return createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });
    };
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const withoutFiveHour = await (await seed({ seven_day: { utilization: 11 } }))
        .fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      expect((await withoutFiveHour.json() as { rate_limit: { primary_window: { used_percent: number } } })
        .rate_limit.primary_window.used_percent).toBe(11);

      const withFiveHour = await (await seed({ five_hour: { utilization: 22 }, seven_day: { utilization: 11 } }))
        .fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      expect((await withFiveHour.json() as { rate_limit: { primary_window: { used_percent: number } } })
        .rate_limit.primary_window.used_percent).toBe(22);
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("logs exactly one line when five_hour is missing and seven_day is unreadable (B-W7-139.2)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsage: { seven_day: { reset_at: new Date(Date.now() + 60_000).toISOString() } } },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as { rate_limit?: unknown; additional_rate_limits: unknown[] };
      expect(body.rate_limit).toBeUndefined();
      expect(body.additional_rate_limits).toEqual([]);
      const lines = errorLog.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("seven_day");
      expect(lines[0]).toContain("1 window ");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("rounds each window's maximum to the nearest integer, halves up (B-W7-139.2 pin)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: {
          five_hour: { utilization: 33.4 },
          seven_day: { utilization: 12.5 },
          seven_day_sonnet: { utilization: 33.6 },
        },
      },
    });
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
    const body = await response.json() as {
      additional_rate_limits: Array<{ quota_key: string; rate_limit: { primary_window: { used_percent: number } } }>;
    };
    const percentByKey = Object.fromEntries(
      body.additional_rate_limits.map((limit) => [limit.quota_key, limit.rate_limit.primary_window.used_percent]),
    );
    // below .5 rounds down, exactly .5 rounds up, above .5 rounds up
    expect(percentByKey).toEqual({ five_hour: 33, seven_day: 13, seven_day_sonnet: 34 });
  });

  it("reports the readable account's percent and stays silent when only some accounts' windows are unreadable (B-W7-139.2 pin)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsage: { five_hour: { utilization: 40 } } },
    });
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsage: { five_hour: { reset_at: new Date(Date.now() + 60_000).toISOString() } } },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as {
        rate_limit: { allowed: boolean; primary_window: { used_percent: number } };
        additional_rate_limits: Array<{ quota_key: string; rate_limit: { primary_window: { used_percent: number } } }>;
      };
      expect(body.rate_limit.primary_window.used_percent).toBe(40);
      expect(body.rate_limit.allowed).toBe(true);
      expect(body.additional_rate_limits.map((limit) => [limit.quota_key, limit.rate_limit.primary_window.used_percent]))
        .toEqual([["five_hour", 40]]);
      // A window with a readable utilization is aggregate data; the partially
      // unreadable account does not log (the all-unreadable case does).
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("still reports the real percent for windows that carry utilization or used_percent (B-W7-139.2 pin)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({
      provider: "codex",
      kind: "oauth",
      metadata: {
        cachedUsage: {
          five_hour: { used_percent: 100 },
          seven_day: { utilization: 0 },
        },
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({ accounts, providers: [], adminToken: ADMIN_TOKEN });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/api/codex/usage"));
      const body = await response.json() as {
        additional_rate_limits: Array<{
          quota_key: string;
          rate_limit: { allowed: boolean; limit_reached: boolean; primary_window: { used_percent: number } };
        }>;
      };
      const byKey = new Map(body.additional_rate_limits.map((limit) => [limit.quota_key, limit.rate_limit]));
      expect(byKey.get("five_hour")).toMatchObject({
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100 },
      });
      // A genuine 0 is readable data and stays a healthy 0.
      expect(byKey.get("seven_day")).toMatchObject({
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 0 },
      });
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("resets expired rate-limit state in bulk", async () => {
    const accounts = new MemoryAccountStore();
    const expired = await accounts.create({
      provider: "codex",
      kind: "oauth",
    });
    await accounts.recordFailure(expired.id, {
      status: 429,
      message: "old limit",
      rateLimitResetAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const active = await accounts.create({
      provider: "codex",
      kind: "oauth",
    });
    await accounts.recordFailure(active.id, {
      status: 429,
      message: "active limit",
      rateLimitResetAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/accounts/reset-expired?provider=codex", {
        method: "POST",
      }),
    );
    const body = (await response.json()) as {
      data: Array<{ id: string; failureCount: number; rateLimitResetAt?: string }>;
    };

    expect(response.status).toBe(200);
    expect(body.data).toEqual([
      expect.objectContaining({
        id: expired.id,
        failureCount: 0,
      }),
    ]);
    expect((await accounts.get(expired.id))?.rateLimitResetAt).toBeUndefined();
    expect((await accounts.get(active.id))?.rateLimitResetAt).toBeDefined();
  });

  it("pauses and reactivates accounts with codex-lb-style actions", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "codex",
      kind: "oauth",
      credentials: { accessToken: "secret-access" },
    });
    await accounts.recordFailure(account.id, {
      status: 401,
      message: "bad token",
      reauthRequiredReason: "bad token",
    });
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const pauseResponse = await gateway.fetch(
      adminRequest(`/admin/accounts/${account.id}/pause`, {
        method: "POST",
      }),
    );
    const paused = (await pauseResponse.json()) as { enabled: boolean };
    expect(pauseResponse.status).toBe(200);
    expect(paused.enabled).toBe(false);

    const reactivateResponse = await gateway.fetch(
      adminRequest(`/admin/accounts/${account.id}/reactivate`, {
        method: "POST",
      }),
    );
    const reactivated = (await reactivateResponse.json()) as {
      enabled: boolean;
      failureCount: number;
      reauthRequiredReason?: string;
      credentials?: unknown;
    };

    expect(reactivateResponse.status).toBe(200);
    expect(reactivated.enabled).toBe(true);
    expect(reactivated.failureCount).toBe(0);
    expect(reactivated.reauthRequiredReason).toBeUndefined();
    expect(reactivated.credentials).toBeUndefined();
  });

  it("lists, deletes, and clears sticky session mappings", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "codex",
      kind: "oauth",
    });
    const stickySessions = new StickyAccountPool(accounts);
    await stickySessions.select({
      provider: "codex",
      kind: "oauth",
      sessionKey: "session-a",
    });
    await stickySessions.select({
      provider: "codex",
      kind: "oauth",
      sessionKey: "session-b",
    });
    const gateway = createGateway({
      accounts,
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const listResponse = await gateway.fetch(
      adminRequest("/admin/sticky-sessions?provider=codex"),
    );
    const listed = (await listResponse.json()) as {
      data: Array<{ key: string; accountId: string }>;
      total: number;
    };

    expect(listResponse.status).toBe(200);
    expect(listed.total).toBe(2);
    expect(listed.data).toContainEqual(
      expect.objectContaining({
        key: "codex:oauth:session-a",
        accountId: account.id,
      }),
    );

    const deleteResponse = await gateway.fetch(
      adminRequest("/admin/sticky-sessions/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "codex:oauth:session-a" }),
      }),
    );
    expect(deleteResponse.status).toBe(200);
    expect(stickySessions.listStickySessions()).toHaveLength(1);

    const clearResponse = await gateway.fetch(
      adminRequest("/admin/sticky-sessions/clear", {
        method: "POST",
      }),
    );
    const cleared = (await clearResponse.json()) as { deleted_count: number };
    expect(clearResponse.status).toBe(200);
    expect(cleared.deleted_count).toBe(1);
    expect(stickySessions.listStickySessions()).toEqual([]);
  });

  it("purges stale sticky session mappings", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({ provider: "codex", kind: "oauth" });
    const stickySessions = new StickyAccountPool(accounts);
    await stickySessions.select({
      provider: "codex",
      kind: "oauth",
      sessionKey: "session-a",
    });
    const gateway = createGateway({
      accounts,
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/sticky-sessions/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxAgeSeconds: 0 }),
      }),
    );
    const body = (await response.json()) as { deleted_count: number };

    expect(response.status).toBe(200);
    expect(body.deleted_count).toBe(1);
    expect(stickySessions.listStickySessions()).toEqual([]);
  });

  it("marks stale prompt-cache sticky sessions and supports stale-only filtering", async () => {
    const oldDate = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    const freshDate = new Date().toISOString();
    const stickySessions = {
      listStickySessions: () => [
        {
          key: "codex:any:prompt_cache:old",
          provider: "codex" as const,
          kind: "prompt_cache" as const,
          sessionKey: "prompt_cache:old",
          accountId: "account-a",
          createdAt: oldDate,
          updatedAt: oldDate,
        },
        {
          key: "codex:any:header:fresh",
          provider: "codex" as const,
          kind: "codex_session" as const,
          sessionKey: "header:fresh",
          accountId: "account-a",
          createdAt: freshDate,
          updatedAt: freshDate,
        },
      ],
      deleteStickySession: () => false,
      clearStickySessions: () => 0,
      purgeStickySessions: () => 0,
    };
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/sticky-sessions?staleOnly=true"),
    );
    const body = (await response.json()) as {
      data: Array<{ kind: string; isStale: boolean; expiresAt: string | null }>;
      stalePromptCacheCount: number;
    };

    expect(response.status).toBe(200);
    expect(body.stalePromptCacheCount).toBe(1);
    expect(body.data).toEqual([
      expect.objectContaining({
        kind: "prompt_cache",
        isStale: true,
        expiresAt: expect.any(String),
      }),
    ]);
  });

  // --- AzDO #2967: typed admin handling of StickySessionCorruptError ---

  it("answers purge with a typed sticky_session_corrupt error that hashes the key instead of echoing it (AzDO 2967)", async () => {
    // Keys persisted before the #107 fingerprint change embed the last 12
    // characters of the bearer Authorization header, so the raw key and the
    // raw updated_at must never reach the response body.
    const rawKey = "codex:oauth:fallback:c3cr4ft-token-tail:session-a";
    const corruptUpdatedAt = "not-a-timestamp";
    const stickySessions = {
      listStickySessions: () => [],
      deleteStickySession: () => false,
      clearStickySessions: () => 0,
      purgeStickySessions: () => {
        throw new StickySessionCorruptError([{ key: rawKey, updatedAt: corruptUpdatedAt }], 3);
      },
    };
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/sticky-sessions/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    const text = await response.text();

    expect(response.status).toBe(500);
    const body = JSON.parse(text) as {
      error: { type: string; corruptCount: number; purged: number; firstKeyFingerprint: string };
    };
    expect(body.error.type).toBe("sticky_session_corrupt");
    expect(body.error.corruptCount).toBe(1);
    expect(body.error.purged).toBe(3);
    expect(text).not.toContain("c3cr4ft-token-tail");
    expect(text).not.toContain("not-a-timestamp");
    expect(text).not.toContain(rawKey);
    // The fingerprint is matchable: sha256 of the full key, first 16 hex
    // characters, computed over the key listed by GET /admin/sticky-sessions.
    expect(body.error.firstKeyFingerprint).toBe(
      createHash("sha256").update(rawKey).digest("hex").slice(0, 16),
    );
  });

  it("keeps the healthy purge path intact (the AzDO 2967 guard)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({ provider: "codex", kind: "oauth" });
    const stickySessions = new StickyAccountPool(accounts);
    await stickySessions.select({
      provider: "codex",
      kind: "oauth",
      sessionKey: "session-a",
    });
    const gateway = createGateway({
      accounts,
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/sticky-sessions/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxAgeSeconds: 0 }),
      }),
    );
    const body = (await response.json()) as { deleted_count: number };

    expect(response.status).toBe(200);
    expect(body.deleted_count).toBe(1);
  });

  it("marks a corrupt updated_at on the sticky session list instead of silently mapping it to age 0 (AzDO 2967)", async () => {
    const corruptDate = "not-a-timestamp";
    const oldDate = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    const stickySessions = {
      listStickySessions: () => [
        {
          key: "codex:oauth:header:corrupt",
          provider: "codex" as const,
          kind: "codex_session" as const,
          sessionKey: "header:corrupt",
          accountId: "account-a",
          createdAt: corruptDate,
          updatedAt: corruptDate,
        },
        {
          key: "codex:any:prompt_cache:old",
          provider: "codex" as const,
          kind: "prompt_cache" as const,
          sessionKey: "prompt_cache:old",
          accountId: "account-a",
          createdAt: oldDate,
          updatedAt: oldDate,
        },
      ],
      deleteStickySession: () => false,
      clearStickySessions: () => 0,
      purgeStickySessions: () => 0,
    };
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/sticky-sessions"));
    const body = (await response.json()) as {
      data: Array<{ key: string; corruptUpdatedAt?: boolean; isStale: boolean; expiresAt: string | null }>;
      corruptUpdatedAtCount?: number;
    };

    expect(response.status).toBe(200);
    const corrupt = body.data.find((row) => row.key === "codex:oauth:header:corrupt");
    expect(corrupt?.corruptUpdatedAt).toBe(true);
    expect(corrupt?.isStale).toBe(false);
    expect(corrupt?.expiresAt).toBeNull();
    const healthy = body.data.find((row) => row.key === "codex:any:prompt_cache:old");
    expect(healthy?.corruptUpdatedAt).toBe(false);
    expect(healthy?.isStale).toBe(true);
    expect(body.corruptUpdatedAtCount).toBe(1);
  });

  it("marks a parseable-but-non-canonical updated_at as corrupt so the marker agrees with the purge predicate (AzDO 2967)", async () => {
    // "2026-01-01T00:00:00Z" parses but is not the Date.toISOString() form
    // (missing milliseconds): the purge throws for it, so the list marker
    // must flag it too - one shared definition of corrupt.
    const stickySessions = {
      listStickySessions: () => [
        {
          key: "codex:oauth:header:legacy",
          provider: "codex" as const,
          kind: "codex_session" as const,
          sessionKey: "header:legacy",
          accountId: "account-a",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        {
          key: "codex:any:prompt_cache:garbage",
          provider: "codex" as const,
          kind: "prompt_cache" as const,
          sessionKey: "prompt_cache:garbage",
          accountId: "account-a",
          createdAt: "garbage",
          updatedAt: "garbage",
        },
      ],
      deleteStickySession: () => false,
      clearStickySessions: () => 0,
      purgeStickySessions: () => 0,
    };
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/sticky-sessions"));
    const body = (await response.json()) as {
      data: Array<{ key: string; corruptUpdatedAt?: boolean; isStale: boolean; expiresAt: string | null }>;
      corruptUpdatedAtCount?: number;
    };

    expect(response.status).toBe(200);
    const legacy = body.data.find((row) => row.key === "codex:oauth:header:legacy");
    expect(legacy?.corruptUpdatedAt).toBe(true);
    expect(body.corruptUpdatedAtCount).toBe(2);
    // Even a corrupt prompt_cache row keeps isStale false and expiresAt null:
    // corruption is surfaced by the marker, never fabricated into staleness.
    const garbageCache = body.data.find((row) => row.key === "codex:any:prompt_cache:garbage");
    expect(garbageCache?.corruptUpdatedAt).toBe(true);
    expect(garbageCache?.isStale).toBe(false);
    expect(garbageCache?.expiresAt).toBeNull();
  });

  it("relays corruptCount and the first row's fingerprint when several rows are corrupt (AzDO 2967)", async () => {
    const firstKey = "codex:oauth:header:first";
    const stickySessions = {
      listStickySessions: () => [],
      deleteStickySession: () => false,
      clearStickySessions: () => 0,
      purgeStickySessions: () => {
        throw new StickySessionCorruptError(
          [
            { key: firstKey, updatedAt: "garbage" },
            { key: "codex:oauth:header:second", updatedAt: "also-garbage" },
          ],
          5,
        );
      },
    };
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/sticky-sessions/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    const body = (await response.json()) as {
      error: { type: string; corruptCount: number; purged: number; firstKeyFingerprint: string };
    };

    expect(response.status).toBe(500);
    expect(body.error.corruptCount).toBe(2);
    expect(body.error.purged).toBe(5);
    expect(body.error.firstKeyFingerprint).toBe(
      createHash("sha256").update(firstKey).digest("hex").slice(0, 16),
    );
  });

  it("still rethrows errors that are not StickySessionCorruptError as the generic 500 (AzDO 2967)", async () => {
    const stickySessions = {
      listStickySessions: () => [],
      deleteStickySession: () => false,
      clearStickySessions: () => 0,
      purgeStickySessions: () => {
        throw new Error("sqlite disk I/O error");
      },
    };
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = gateway.fetch(
      adminRequest("/admin/sticky-sessions/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );

    // The generic-500 conversion happens in the serve wrapper; at the fetch
    // boundary the rethrow is observable as a rejected promise carrying the
    // original error - never the typed sticky_session_corrupt body.
    await expect(response).rejects.toThrow("sqlite disk I/O error");
  });

  it("lists and clears request logs", async () => {
    const requestLogs = new MemoryRequestLogStore();
    const requestId = "request-a";
    requestLogs.createRequestLog({
      requestId,
      provider: "codex",
      route: "/v1/responses",
      model: "gpt-5.3-codex",
      sessionKey: "session-a",
      accountId: "account-a",
      eventType: "selected",
      attempt: 1,
    });
    requestLogs.createRequestLog({
      requestId,
      provider: "codex",
      route: "/v1/responses",
      model: "gpt-5.3-codex",
      sessionKey: "session-a",
      accountId: "account-a",
      eventType: "response",
      attempt: 1,
      status: 200,
      retryable: false,
    });
    requestLogs.createRequestLog({
      requestId: "request-follow-up",
      provider: "codex",
      route: "/backend-api/codex/responses",
      sessionKey: "session-a",
      accountId: "account-a",
      eventType: "response",
      attempt: 1,
      status: 200,
      retryable: false,
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      requestLogs,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const listResponse = await gateway.fetch(
      adminRequest("/admin/request-logs?provider=codex&status=200"),
    );
    const listed = (await listResponse.json()) as {
      data: Array<{ accountId: string; status: number }>;
    };
    expect(listResponse.status).toBe(200);
    expect(listed.data).toEqual(expect.arrayContaining([
      expect.objectContaining({
        requestId,
        accountId: "account-a",
        status: 200,
      }),
    ]));

    const groupedResponse = await gateway.fetch(
      adminRequest("/admin/request-logs?provider=codex&grouped=true"),
    );
    const grouped = (await groupedResponse.json()) as {
      object: string;
      data: Array<{ requestId: string; model?: string; finalStatus?: number; events: unknown[] }>;
    };
    expect(grouped.object).toBe("request_log_group_list");
    expect(grouped.data).toEqual(expect.arrayContaining([
      expect.objectContaining({
        requestId: "request-follow-up",
        model: "gpt-5.3-codex",
        finalStatus: 200,
      }),
      expect.objectContaining({
        requestId,
        model: "gpt-5.3-codex",
        finalStatus: 200,
        events: expect.arrayContaining([
          expect.objectContaining({ eventType: "selected" }),
          expect.objectContaining({ eventType: "response" }),
        ]),
      }),
    ]));

    const clearResponse = await gateway.fetch(
      adminRequest("/admin/request-logs/clear", {
        method: "POST",
      }),
    );
    const cleared = (await clearResponse.json()) as { deleted_count: number };
    expect(clearResponse.status).toBe(200);
    expect(cleared.deleted_count).toBe(3);
  });

  it("resets transient account failure state", async () => {
    const accounts = new MemoryAccountStore();
    const account = await accounts.create({
      provider: "codex",
      kind: "oauth",
      enabled: false,
      credentials: { accessToken: "secret-access" },
    });
    await accounts.recordFailure(account.id, {
      status: 401,
      message: "bad token",
      reauthRequiredReason: "bad token",
    });
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest(`/admin/accounts/${account.id}/reset`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enable: true }),
      }),
    );
    const body = (await response.json()) as {
      enabled: boolean;
      failureCount: number;
      lastErrorAt?: string;
      rateLimitResetAt?: string;
      reauthRequiredReason?: string;
      credentials?: unknown;
    };

    expect(response.status).toBe(200);
    expect(body.enabled).toBe(true);
    expect(body.failureCount).toBe(0);
    expect(body.lastErrorAt).toBeUndefined();
    expect(body.rateLimitResetAt).toBeUndefined();
    expect(body.reauthRequiredReason).toBeUndefined();
    expect(body.credentials).toBeUndefined();
  });
});
