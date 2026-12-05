import { afterEach, describe, expect, test, vi } from "vitest";
import {
  MemoryAccountStore,
  UsageRefreshService,
  type ProviderAdapter,
} from "../src";
import type { AccountRecord } from "../src/accounts";

class CrashingListAccountStore extends MemoryAccountStore {
  override async listByProvider(): Promise<AccountRecord[]> {
    throw new Error("store read failed: disk full");
  }
}

/** Yields a few event-loop turns so rejected promises settle deterministically. */
async function settleRejections(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createUsageProvider(
  refreshUsage: ProviderAdapter["refreshUsage"],
  id: ProviderAdapter["id"] = "codex",
): ProviderAdapter {
  return {
    id,
    displayName: "Test Codex",
    routes: [],
    async listModels() {
      return [];
    },
    async handleRequest() {
      return new Response(null, { status: 204 });
    },
    refreshUsage,
  };
}

describe("B-W7-33: a scheduled usage refresh observes its result and never dies as an unhandled rejection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a crashing scheduled refresh surfaces loud on the error channel and still reschedules, on every cycle", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    // intervalMs: 1 with real timers: the scheduler re-arms through the
    // real setTimeout path (scheduleNext), so cycles 2, 3, ... run on
    // their own while the test waits on readiness, never on a clock.
    const service = new UsageRefreshService({
      accounts: new CrashingListAccountStore(),
      providers: [
        createUsageProvider(async () => ({
          ok: true,
          metadata: { cachedUsageAt: Date.now() },
        })),
      ],
      intervalMs: 1,
    });

    try {
      service.start();

      // Cycle 1 runs immediately from start() and crashes on the store read.
      await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled(), { timeout: 5_000 });
      // Cycle 2 (and beyond) run through the real scheduleNext setTimeout.
      await vi.waitFor(() => expect(errorSpy.mock.calls.length).toBeGreaterThanOrEqual(2), {
        timeout: 5_000,
      });

      const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toMatch(/scheduled usage refresh/i);
      expect(logged).toMatch(/disk full/);

      await settleRejections();
      expect(unhandled).toEqual([]);
    } finally {
      service.stop();
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  test("a scheduled refresh ending with failed accounts observes its result and names the consequence on the error channel", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MemoryAccountStore();
    await store.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsageAt: Date.now() - 10_000 },
    });
    const provider = createUsageProvider(async () => ({
      ok: false,
      status: 500,
      message: "usage endpoint down",
    }));
    // A caller-wired handler is deliberately a no-op here: the scheduled
    // cycle itself must still observe and surface the run result.
    const service = new UsageRefreshService({
      accounts: store,
      providers: [provider],
      intervalMs: 1,
      onError: () => {},
    });

    try {
      service.start();

      await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled(), { timeout: 5_000 });

      const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toMatch(/scheduled usage refresh/i);
      expect(logged).toMatch(/1 failed/);
    } finally {
      service.stop();
    }
  });
});

describe("B-W7-34: the default configuration emits refresh failures somewhere real", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("with no onError wired, a failed refresh lands on the error channel naming the account, provider, and cause", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MemoryAccountStore();
    const account = await store.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsageAt: Date.now() - 10_000 },
    });
    const provider = createUsageProvider(async () => ({
      ok: false,
      status: 500,
      message: "usage endpoint down",
    }));
    // Default construction: no onError handler at all.
    const service = new UsageRefreshService({
      accounts: store,
      providers: [provider],
      intervalMs: 1,
    });

    try {
      await service.refreshOnce();

      expect(errorSpy).toHaveBeenCalled();
      const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toMatch(/usage refresh failed/i);
      expect(logged).toContain(account.id);
      expect(logged).toContain("codex");
      expect(logged).toContain("usage endpoint down");
      expect(logged).toContain("status=500");
    } finally {
      service.stop();
    }
  });

  test("a wired onError receives the failure event, and the default error channel stays silent", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MemoryAccountStore();
    const account = await store.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsageAt: Date.now() - 10_000 },
    });
    const onError = vi.fn();
    const provider = createUsageProvider(async () => ({
      ok: false,
      status: 500,
      message: "usage endpoint down",
    }));
    const service = new UsageRefreshService({
      accounts: store,
      providers: [provider],
      intervalMs: 1,
      onError,
    });

    try {
      await service.refreshOnce();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith({
        accountId: account.id,
        provider: "codex",
        status: 500,
        message: "usage endpoint down",
      });
      // A wired handler owns the event: the default error channel stays
      // out of the way instead of double-emitting.
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      service.stop();
    }
  });

  test("a successful refresh emits nothing, through the wired handler or the error channel", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MemoryAccountStore();
    const account = await store.create({
      provider: "codex",
      kind: "oauth",
      metadata: { cachedUsageAt: Date.now() - 10_000 },
    });
    const onError = vi.fn();
    const provider = createUsageProvider(async () => ({
      ok: true,
      metadata: {
        cachedUsageAt: Date.now(),
        cachedUsage: { five_hour: { utilization: 10, resets_at: null } },
      },
    }));
    const service = new UsageRefreshService({
      accounts: store,
      providers: [provider],
      intervalMs: 1,
      onError,
    });

    try {
      await service.refreshOnce();

      expect(onError).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      const updated = await store.get(account.id);
      expect(updated?.metadata.cachedUsageAt).toBeGreaterThan(0);
    } finally {
      service.stop();
    }
  });
});
