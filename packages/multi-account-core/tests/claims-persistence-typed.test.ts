import { mkdir } from "node:fs/promises";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createClaimsManager } from "../src/claims";
import { createAccountManagerForProvider } from "../src/account-manager";
import { AccountStore } from "../src/account-store";
import { initCoreConfig, loadConfig, resetConfigCache, updateConfigField } from "../src/config";
import { setAccountsFilename } from "../src/constants";
import { getConfigDir } from "../src/utils";
import { LockAcquisitionError } from "../src/file-lock";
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
      // Matches the real syncToOpenCode signature (Pick<StoredAccount, ...>), whose accessToken/expiresAt are optional.
      syncToOpenCode: (account: { refreshToken: string; accessToken?: string; expiresAt?: number }) => void;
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

// B-W7-73: the claims lock loop swallowed stat/rm failures on the
// existing lock, so a stale lock that could not be inspected or cleared
// spun the for(;;) forever - writeClaim hung with zero indication while
// the true cause stayed invisible. The loop now fails typed (reusing the
// landed LockAcquisitionError) when the lock cannot be inspected or
// broken; benign races (the lock vanishing mid-inspection, another owner
// re-locking mid-removal) still retry quietly.
describe("B-W7-73: the claims lock loop fails typed instead of hanging on an uninspectable/unremovable lock", () => {
  let envCleanup: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    const env = await setupTestEnv();
    envCleanup = env.cleanup;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (envCleanup) {
      await envCleanup();
      envCleanup = undefined;
    }
  });

  test("an uninspectable claims lock (stat EACCES) rejects typed instead of spinning forever", { timeout: 2000 }, async () => {
    const claimsFile = "test-claims-lock-stat.json";
    const claims = createClaimsManager(claimsFile);
    const lockPath = `${join(getConfigDir(), claimsFile)}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    const statSpy = vi.spyOn(fs, "stat").mockRejectedValue(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );

    let caught: unknown;
    try {
      await claims.writeClaim("acct-lock-1");
    } catch (error) {
      caught = error;
    } finally {
      statSpy.mockRestore();
    }
    expect(caught).toBeInstanceOf(LockAcquisitionError);
    expect((caught as Error).message).toMatch(/could not be inspected or cleared/);
    expect((caught as Error).message).toMatch(/EACCES/);
  });

  test("an unremovable stale claims lock (rm EACCES) rejects typed instead of spinning forever", { timeout: 2000 }, async () => {
    const claimsFile = "test-claims-lock-rm.json";
    const claims = createClaimsManager(claimsFile);
    const lockPath = `${join(getConfigDir(), claimsFile)}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    // An owner marker inside makes the chmod-000 dir genuinely unremovable
    // on darwin (scandir is denied), like a crashed holder's lock.
    await fs.writeFile(join(lockPath, "owner-canary"), "canary", "utf-8");
    const stale = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, stale, stale);

    try {
      await fs.chmod(lockPath, 0o000);
      let caught: unknown;
      try {
        await claims.writeClaim("acct-lock-2");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LockAcquisitionError);
      expect((caught as Error).message).toMatch(/could not be inspected or cleared/);
      expect((caught as Error).message).toMatch(/EACCES/);
    } finally {
      await fs.chmod(lockPath, 0o700).catch(() => {});
    }
  });

  test("the guard: a lock vanishing between EEXIST and stat re-races quietly and acquires", async () => {
    const claimsFile = "test-claims-lock-gone.json";
    const claims = createClaimsManager(claimsFile);
    const lockPath = `${join(getConfigDir(), claimsFile)}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    // The EEXIST-then-stat race: another owner removes the lock exactly
    // while we inspect it - the next mkdir re-races and wins.
    const statSpy = vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
      await fs.rm(lockPath, { recursive: true, force: true });
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    });

    try {
      await claims.writeClaim("acct-lock-3");
      const claimsPathFull = join(getConfigDir(), claimsFile);
      const stored = JSON.parse(await fs.readFile(claimsPathFull, "utf-8")) as Record<string, unknown>;
      expect(stored["acct-lock-3"]).toBeDefined();
    } finally {
      statSpy.mockRestore();
    }
  });

  test("the guard: a stale-but-removable claims lock is still broken and acquisition proceeds", async () => {
    const claimsFile = "test-claims-lock-stale.json";
    const claims = createClaimsManager(claimsFile);
    const lockPath = `${join(getConfigDir(), claimsFile)}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    const stale = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, stale, stale);

    await claims.writeClaim("acct-lock-4");

    const claimsPathFull = join(getConfigDir(), claimsFile);
    const stored = JSON.parse(await fs.readFile(claimsPathFull, "utf-8")) as Record<string, unknown>;
    expect(stored["acct-lock-4"]).toBeDefined();
  });
});
