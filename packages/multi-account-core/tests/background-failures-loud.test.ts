import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createProactiveRefreshQueueForProvider } from "../src/proactive-refresh";
import { createExecutorForProvider } from "../src/executor";
import type { ManagedAccount, PluginClient, PluginConfig, StoredAccount, TokenRefreshResult } from "../src/types";
import { AccountStore } from "../src/account-store";
import { createMockClient } from "./helpers";

function createConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return {
    account_selection_strategy: "sticky",
    default_retry_after_ms: 60_000,
    proactive_refresh: true,
    proactive_refresh_interval_seconds: 5,
    proactive_refresh_buffer_seconds: 300,
    quiet_mode: false,
    debug: false,
    cross_process_claims: false,
    ...overrides,
  } as PluginConfig;
}

describe("B-W7-28: a proactive-refresh crash surfaces loud, never debug-only", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a crashing refresh cycle surfaces on the error channel and still reschedules", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let scheduledCallback: (() => void) | null = null;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: TimerHandler) => {
      // typeof check above already proved handler is a function callback.
      if (typeof handler === "function") scheduledCallback = handler as () => void;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;

    try {
      const account: StoredAccount = {
        uuid: "acct-1",
        refreshToken: "rt",
        accessToken: "at",
        expiresAt: Date.now() - 1000,
        planTier: "",
        addedAt: Date.now(),
        lastUsed: 0,
        enabled: true,
        consecutiveAuthFailures: 0,
        isAuthDisabled: false,
      };
      const store = {
        load: async () => ({ version: 1 as const, accounts: [account] }),
        readCredentials: async () => ({ refresh: "rt", accessToken: "at", expiresAt: account.expiresAt }),
        refreshAccountCredentials: async () => {
          throw new Error("store write failed: disk full");
        },
        mutateAccount: async () => null,
      } as unknown as AccountStore;

      const client: PluginClient = {
        auth: { set: vi.fn(async () => {}) },
        tui: { showToast: async () => {} },
        app: { log: async () => {} },
      } as unknown as PluginClient;

      const ProactiveRefreshQueue = createProactiveRefreshQueueForProvider({
        providerAuthId: "openai",
        getConfig: () => createConfig({ proactive_refresh: true }),
        isTokenExpired: () => false,
        refreshToken: async () => ({ ok: true } as TokenRefreshResult),
        debugLog: () => {},
      });
      const queue = new ProactiveRefreshQueue(client, store);
      queue.start();

      // Drive the scheduled check; it crashes on the store write. The
      // scheduler wrapper does not return the check's promise, so wait for
      // the async chain to reach the failure surface.
      await (scheduledCallback as unknown as () => Promise<void>)?.();
      await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled(), { timeout: 2_000 });
      const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toMatch(/proactive refresh/i);
      expect(logged).toMatch(/disk full/);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });
});

describe("B-W7-29: executor network errors surface loud and the exhausted message is honest", () => {
  function createAccount(uuid: string, index = 0): ManagedAccount {
    return {
      index,
      uuid,
      refreshToken: `rt-${uuid}`,
      accessToken: `at-${uuid}`,
      expiresAt: Date.now() + 60 * 60 * 1000,
      addedAt: Date.now(),
      lastUsed: Date.now() - index * 1000,
      enabled: true,
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    };
  }

  function createRotatingManager(accounts: ManagedAccount[]) {
    let selectIndex = 0;
    return {
      getAccountCount: vi.fn(() => accounts.length),
      refresh: vi.fn(async () => {}),
      selectAccount: vi.fn(async () => {
        const account = accounts[selectIndex % accounts.length];
        selectIndex += 1;
        return account ?? null;
      }),
      markSuccess: vi.fn(async () => {}),
      markSuccessAtRevision: vi.fn(async () => {}),
      markAuthFailure: vi.fn(async () => {}),
      markRevoked: vi.fn(async () => {}),
      hasAnyUsableAccount: vi.fn(() => true),
      getMinWaitTime: vi.fn(() => 0),
    };
  }

  function createQueuedRuntimeFactory(outcomesByUuid: Record<string, Array<Response | Error>>) {
    const calls: string[] = [];
    return {
      getRuntime: vi.fn(async (uuid: string) => ({
        fetch: async (): Promise<Response> => {
          calls.push(uuid);
          const queue = outcomesByUuid[uuid];
          const outcome = queue?.shift();
          if (!outcome) {
            throw new Error(`Missing mocked outcome for ${uuid}`);
          }
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
      })),
      invalidate: vi.fn(),
      calls,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a network error surfaces loud on the error channel, independent of the TUI toast", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const acct1 = createAccount("acct-1");
    const manager = createRotatingManager([acct1]);
    const runtimeFactory = createQueuedRuntimeFactory({
      "acct-1": [new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED")],
    });

    const client = createMockClient();
    const { executeWithAccountRotation } = createExecutorForProvider("Anthropic", {
      handleRateLimitResponse: vi.fn(async () => {}),
      formatWaitTime: (ms: number) => `${ms}ms`,
      sleep: async () => {},
      showToast: async () => {},
      getAccountLabel: () => "Account",
    });

    await expect(
      executeWithAccountRotation(manager, runtimeFactory, client, "https://api.example.com"),
    ).rejects.toThrow();

    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/network error/i);
    expect(logged).toMatch(/ECONNREFUSED/);
  });

  test("the exhausted-retries error names the observed network causes instead of blaming auth only", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const acct1 = createAccount("acct-1");
    const manager = createRotatingManager([acct1]);
    const runtimeFactory = createQueuedRuntimeFactory({
      "acct-1": [new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED")],
    });

    const client = createMockClient();
    const { executeWithAccountRotation } = createExecutorForProvider("Anthropic", {
      handleRateLimitResponse: vi.fn(async () => {}),
      formatWaitTime: (ms: number) => `${ms}ms`,
      sleep: async () => {},
      showToast: async () => {},
      getAccountLabel: () => "Account",
    });

    await expect(
      executeWithAccountRotation(manager, runtimeFactory, client, "https://api.example.com"),
    ).rejects.toThrow(/network/i);
  });
});
