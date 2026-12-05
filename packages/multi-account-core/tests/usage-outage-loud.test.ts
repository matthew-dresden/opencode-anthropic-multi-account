import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import { createRateLimitHandlers } from "../src/rate-limit";
import type { RateLimitRevision } from "../src/account-manager";
import type { ManagedAccount, PluginClient, UsageLimits } from "../src/types";

// RateLimitRevision is a compile-time brand over a plain epoch-ms number; the cast is runtime-honest.
function asRevision(ms: number): RateLimitRevision {
  return ms as RateLimitRevision;
}

function createAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    index: 0,
    uuid: "acct-1",
    accountId: "acct-id-1",
    refreshToken: "refresh-1",
    accessToken: "access-1",
    addedAt: Date.now(),
    lastUsed: Date.now(),
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    ...overrides,
  };
}

function createClient(): PluginClient {
  return {
    auth: { set: async () => {} },
    tui: { showToast: async () => {} },
    app: { log: async () => {} },
  };
}

function createManager() {
  return {
    markRateLimited: vi.fn(async () => {}),
    markRateLimitedAtRevision: vi.fn(async () => asRevision(Date.now())),
    applyUsageCache: vi.fn(async () => {}),
    applyUsageCacheAtRevision: vi.fn(async () => {}),
    getAccountCount: vi.fn(() => 2),
  };
}

describe("B-W7-32: a usage-API outage degrades loudly, its reason never discarded", () => {
  const fetchUsage = vi.fn();

  const handlers = createRateLimitHandlers({
    fetchUsage,
    getConfig: () => ({ default_retry_after_ms: 60_000 }),
    formatWaitTime: (ms) => `${Math.ceil(ms / 1000)}s`,
    getAccountLabel: () => "Account 1",
    showToast: vi.fn(async () => {}),
  });

  let errorSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    fetchUsage.mockReset();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function logged(): string {
    return errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
  }

  test("a thrown usage-fetch error surfaces loud on the error channel when routing degrades", async () => {
    const now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    fetchUsage.mockRejectedValue(new Error("usage endpoint unreachable: ECONNREFUSED"));
    const manager = createManager();

    await handlers.handleRateLimitResponse(
      manager,
      createClient(),
      createAccount({ cachedUsageAt: now - 60_000 }),
      new Response("", { status: 429, headers: { "retry-after-ms": "5000" } }),
    );

    expect(manager.markRateLimitedAtRevision).toHaveBeenCalledWith("acct-1", 5_000);
    expect(manager.applyUsageCacheAtRevision).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    expect(logged()).toMatch(/usage api/i);
    expect(logged()).toMatch(/ECONNREFUSED/);
    expect(logged()).toMatch(/acct-id-1/);
    nowSpy.mockRestore();
  });

  test("a usage-API error result surfaces its reason loud on the error channel when routing degrades", async () => {
    const now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    fetchUsage.mockResolvedValue({ ok: false, reason: "HTTP 503 Service Unavailable" });
    const manager = createManager();

    await handlers.handleRateLimitResponse(
      manager,
      createClient(),
      createAccount({ cachedUsageAt: now - 60_000 }),
      new Response("", { status: 429, headers: { "retry-after-ms": "5000" } }),
    );

    expect(manager.applyUsageCacheAtRevision).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    expect(logged()).toMatch(/usage api/i);
    expect(logged()).toMatch(/HTTP 503 Service Unavailable/);
    expect(logged()).toMatch(/acct-id-1/);
    nowSpy.mockRestore();
  });

  test("fetchUsageLimits keeps the null contract on failure but never silently discards the reason", async () => {
    fetchUsage.mockRejectedValue(new Error("usage endpoint unreachable: ECONNREFUSED"));

    const result = await handlers.fetchUsageLimits("access-1", "acct-id-9");

    expect(result).toBeNull();
    expect(errorSpy).toHaveBeenCalled();
    expect(logged()).toMatch(/usage api/i);
    expect(logged()).toMatch(/ECONNREFUSED/);
    expect(logged()).toMatch(/acct-id-9/);
  });

  test("a successful usage refresh stays quiet on the error channel", async () => {
    const now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const usage: UsageLimits = {
      five_hour: { utilization: 80, resets_at: null },
      seven_day: null,
      seven_day_sonnet: null,
    };
    fetchUsage.mockResolvedValue({ ok: true, data: usage });
    const manager = createManager();

    await handlers.handleRateLimitResponse(
      manager,
      createClient(),
      createAccount({ cachedUsageAt: now - 60_000 }),
      new Response("", { status: 429, headers: { "retry-after-ms": "5000" } }),
    );

    expect(manager.applyUsageCacheAtRevision).toHaveBeenCalledWith(
      "acct-1",
      usage,
      { observedAt: now, expectedRateLimitRevision: now },
    );
    expect(errorSpy).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  test("a cooldown-gated refresh skip is not an outage and stays quiet", async () => {
    const now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const manager = createManager();

    await handlers.handleRateLimitResponse(
      manager,
      createClient(),
      createAccount({ cachedUsageAt: now - 5_000 }),
      new Response("", { status: 429, headers: { "retry-after-ms": "5000" } }),
    );

    expect(fetchUsage).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });
});
