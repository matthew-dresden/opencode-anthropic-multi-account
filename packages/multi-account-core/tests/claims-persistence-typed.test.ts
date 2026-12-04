import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createClaimsManager } from "../src/claims";
import { createAccountManagerForProvider } from "../src/account-manager";
import { AccountStore } from "../src/account-store";
import { initCoreConfig, loadConfig, resetConfigCache, updateConfigField } from "../src/config";
import { setAccountsFilename } from "../src/constants";
import { setupTestEnv } from "./helpers";

const ACCOUNTS_FILE = "test-accounts-bw7.json";
const CONFIG_FILE = "test-config-bw7.json";

let cleanup: (() => Promise<void>) | undefined;

function createAuth(refresh: string) {
  return {
    type: "oauth" as const,
    refresh,
    access: `access-${refresh}`,
    expires: Date.now() + 60 * 60 * 1000,
  };
}

describe("B-W7-24: a failed claim write rejects, never resolves as-if-held", () => {
  beforeEach(async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    initCoreConfig(CONFIG_FILE);
    resetConfigCache();
    await loadConfig();
  });

  afterEach(async () => {
    resetConfigCache();
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
  });

  test("a writeClaim over an unwritable claims path rejects typed", async () => {
    const claims = createClaimsManager("test-claims-bw7.json");
    // The claims path is a DIRECTORY: the lock/read/write under it fails.
    await mkdir(join(await claimsPath("test-claims-bw7.json"), "x"), { recursive: true }).catch(() => {});
    await expect(claims.writeClaim("acct-1")).rejects.toThrow();
  });

  test("a healthy claim write and release roundtrip (the guard)", async () => {
    const claims = createClaimsManager("test-claims-bw7-guard.json");
    await claims.writeClaim("acct-1");
    await claims.releaseClaim("acct-1");
  });
});

describe("B-W7-25/26/27: background persistence failures surface loud, never silently", () => {
  beforeEach(async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    setAccountsFilename(ACCOUNTS_FILE);
    initCoreConfig(CONFIG_FILE);
    resetConfigCache();
    await loadConfig();
    await updateConfigField("cross_process_claims", true);
  });

  afterEach(async () => {
    setAccountsFilename("multiauth-accounts.json");
    resetConfigCache();
    vi.restoreAllMocks();
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
  });

  test("a failing background claim write surfaces loud during selection", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
      writeClaim: async () => {
        throw new Error("claims disk unavailable");
      },
    });

    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-a"));
    await manager.selectAccount();
    // The fire-and-forget write rejects; give the microtask queue a beat
    // via an awaited no-op through the store.
    await store.load();

    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/claim write/i);
    expect(logged).toMatch(/claims disk unavailable/);
  });

  test("a failing opencode auth sync surfaces loud (stale credentials never persist silently)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
    });

    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-b"));
    const account = manager.getAccounts()[0];
    if (!account) throw new Error("no account seeded");
    (manager as unknown as { client: { auth: { set: () => Promise<void> } } }).client = {
      auth: {
        set: async () => {
          throw new Error("opencode auth endpoint down");
        },
      },
    };

    (manager as unknown as {
      syncToOpenCode: (account: { refreshToken: string; accessToken: string; expiresAt: number }) => void;
    }).syncToOpenCode(account);

    await store.load();
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/opencode auth sync/i);
    expect(logged).toMatch(/opencode auth endpoint down/);
  });
});

async function claimsPath(filename: string): Promise<string> {
  const { getConfigDir } = await import("../src/utils");
  return join(getConfigDir(), filename);
}
