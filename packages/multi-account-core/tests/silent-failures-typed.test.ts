import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createClaimsManager } from "../src/claims";
import { createAccountManagerForProvider } from "../src/account-manager";
import { AccountStore, type DiskCredentials } from "../src/account-store";
import { createExecutorForProvider, type ExecutorDependencies } from "../src/executor";
import { withDirectoryLock } from "../src/file-lock";
import { CorruptStorageError, readStorageFromDisk } from "../src/storage";
import type {
  ManagedAccount,
  PluginClient,
  StoredAccount,
} from "../src/types";
import { setAccountsFilename } from "../src/constants";
import { initCoreConfig, loadConfig, resetConfigCache } from "../src/config";
import { createTestDir, setupTestEnv } from "./helpers";

const ACCOUNTS_FILE = "test-accounts-silent-bw7.json";
const CONFIG_FILE = "test-config-silent-bw7.json";

let cleanup: (() => Promise<void>) | undefined;

function createAuth(refresh: string) {
  return {
    type: "oauth" as const,
    refresh,
    access: `access-${refresh}`,
    expires: Date.now() + 60 * 60 * 1000,
  };
}

function createStoredAccount(uuid: string, refreshToken: string): StoredAccount {
  const now = Date.now();
  return {
    uuid,
    email: `${uuid}@example.com`,
    planTier: "",
    refreshToken,
    addedAt: now,
    lastUsed: now,
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
  };
}

async function getClaimsPath(filename: string): Promise<string> {
  const { getConfigDir } = await import("../src/utils");
  return join(getConfigDir(), filename);
}

function createManagedAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    index: 0,
    uuid: "acct-1",
    refreshToken: "rt-1",
    addedAt: Date.now(),
    lastUsed: Date.now(),
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    ...overrides,
  };
}

function createMockClient(): PluginClient {
  return {
    auth: { set: async () => {} },
    tui: { showToast: async () => {} },
    app: { log: async () => {} },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// B-W7-59: an EACCES (or corrupt) claims file was silently treated as
// "no claims" - the double-booking class: this process believes it can
// claim an account another process holds. Only a MISSING file means
// "no claims"; everything else must fail typed.
describe("B-W7-59: an unreadable or corrupt claims file fails typed, never reads as no-claims", () => {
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

  test("an EACCES claims file rejects typed instead of resolving {}", async () => {
    const claims = createClaimsManager("silent-claims-bw759.json");
    const claimsPath = await getClaimsPath("silent-claims-bw759.json");
    await fs.writeFile(claimsPath, JSON.stringify({ held: { pid: 1, at: Date.now() } }), "utf-8");
    await fs.chmod(claimsPath, 0o000);
    try {
      const error: unknown = await claims.readClaims().then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe("ClaimsReadError");
      expect((error as { reason?: string }).reason).toBe("unreadable");
      expect((error as { path?: string }).path).toBe(claimsPath);
    } finally {
      await fs.chmod(claimsPath, 0o600);
    }
  });

  test("a corrupt (unparseable) claims file rejects typed with the parse reason", async () => {
    const claims = createClaimsManager("silent-claims-bw759-corrupt.json");
    const claimsPath = await getClaimsPath("silent-claims-bw759-corrupt.json");
    await fs.writeFile(claimsPath, "{ this-is-not-valid-json", "utf-8");

    const error: unknown = await claims.readClaims().then(
      () => null,
      (rejected: unknown) => rejected,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("ClaimsReadError");
    expect((error as { reason?: string }).reason).toBe("parse");
    // Fragment-free doctrine: no file content in the message.
    expect((error as Error).message).not.toContain("this-is-not-valid-json");
  });

  test("a claims file that is not an object rejects typed", async () => {
    const claims = createClaimsManager("silent-claims-bw759-array.json");
    const claimsPath = await getClaimsPath("silent-claims-bw759-array.json");
    await fs.writeFile(claimsPath, "[]", "utf-8");

    const error: unknown = await claims.readClaims().then(
      () => null,
      (rejected: unknown) => rejected,
    );
    expect((error as Error).name).toBe("ClaimsReadError");
    expect((error as { reason?: string }).reason).toBe("parse");
  });

  test("the guard: a missing claims file still reads as no-claims", async () => {
    const claims = createClaimsManager("silent-claims-bw759-missing.json");
    expect(await claims.readClaims()).toEqual({});
  });
});

// B-W7-60: markAuthFailure ignored mutateStorageIfCredentialsMatch's
// boolean - a concurrent credential rewrite silently dropped the
// auth-failure record, so a failing account never accrued failures.
describe("B-W7-60: a dropped guarded auth-failure record surfaces loud", () => {
  beforeEach(async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    setAccountsFilename(ACCOUNTS_FILE);
    initCoreConfig(CONFIG_FILE);
    resetConfigCache();
    await loadConfig();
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

  test("a CAS-mismatched markAuthFailure logs the drop loud", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      // Required deps; these tests never reach the refresh/expiry paths, so the stubs are never invoked.
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
    });
    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-bw760"));
    const uuid = manager.getAccounts()[0]?.uuid;
    if (!uuid) throw new Error("no seeded account");

    const staleExpected = { refreshToken: "canary-stale-token" } as unknown as DiskCredentials;
    await manager.markAuthFailure(uuid, { ok: false, permanent: false }, staleExpected);

    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/NOT applied/);
    expect(logged).toMatch(/auth-failure record/);
  });

  test("the guard: a matching CAS still applies the record silently", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      // Required deps; these tests never reach the refresh/expiry paths, so the stubs are never invoked.
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
    });
    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-bw760b"));
    const account = manager.getAccounts()[0];
    if (!account?.uuid) throw new Error("no seeded account");

    const expected = {
      refreshToken: account.refreshToken,
      accessToken: account.accessToken,
      expiresAt: account.expiresAt,
    } as unknown as DiskCredentials;
    await manager.markAuthFailure(account.uuid, { ok: false, permanent: false }, expected);

    expect(errorSpy).not.toHaveBeenCalled();
  });
});

// B-W7-61: backupCorruptContent swallowed backup-write failures - the
// typed corruption error surfaced, but the ONLY recovery evidence (the
// pre-failure backup) was lost without a trace.
describe("B-W7-61: a failed corrupt-storage backup is named in the typed error", () => {
  beforeEach(async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
  });

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
  });

  test("an unwritable backup target surfaces the backup failure in CorruptStorageError", async () => {
    const env = await setupTestEnv();
    const storagePath = join(env.dir, "accounts-bw761.json");
    await fs.writeFile(storagePath, "{ this-is-corrupt", "utf-8");
    // The store's directory is made read-only: the backup write fails
    // (EACCES) while the corrupt file itself stays readable.
    await fs.chmod(env.dir, 0o500);
    try {
      const error: unknown = await readStorageFromDisk(storagePath, true).then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(CorruptStorageError);
      expect((error as { reason?: string }).reason).toBe("parse");
      expect((error as { backupFailure?: string }).backupFailure).toBeDefined();
      expect((error as Error).message).toMatch(/backup/i);
    } finally {
      await fs.chmod(env.dir, 0o700);
      await env.cleanup();
    }
  });

  test("the guard: a healthy backup keeps backupFailure unset and writes the .bak", async () => {
    const env = await setupTestEnv();
    try {
      const storagePath = join(env.dir, "accounts-bw761b.json");
      await fs.writeFile(storagePath, "{ this-is-corrupt", "utf-8");
      const error: unknown = await readStorageFromDisk(storagePath, true).then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(CorruptStorageError);
      expect((error as { backupFailure?: string }).backupFailure).toBeUndefined();
      const backups = (await fs.readdir(env.dir)).filter(
        (name) => name.startsWith("accounts-bw761b.json.corrupt.") && name.endsWith(".bak"),
      );
      expect(backups.length).toBe(1);
    } finally {
      await env.cleanup();
    }
  });
});

// B-W7-62: the lease-renewal interval swallowed utimes failures - a
// stolen/removed lease left the critical section running unguarded
// while the holder believed it still held the lock.
describe("B-W7-62: a lost lock lease fails the held work typed", () => {
  test("removing the lease mid-section rejects with a typed lease-lost error", async () => {
    const dir = createTestDir();
    const targetPath = join(dir, "resource");
    const lockPath = `${targetPath}.lock`;
    await fs.mkdir(dir, { recursive: true });

    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });

    let lockOutcome: unknown;
    const lockP = withDirectoryLock(targetPath, async () => {
      entered();
      await hold;
    }, { staleMs: 30, retryDelayMs: 1, retries: 50 }).then(
      () => "settled",
      (rejected: unknown) => rejected,
    );

    try {
      await enteredP;
      const entries = await fs.readdir(lockPath);
      const lease = entries.find((name) => name.startsWith("owner-"));
      if (!lease) throw new Error("no lease file found");
      // Simulate the theft: the lease file disappears; the next renewal
      // tick cannot refresh it and the holder must learn typed.
      await fs.rm(join(lockPath, lease), { force: true });

      lockOutcome = await lockP;
      expect(lockOutcome).toBeInstanceOf(Error);
      expect((lockOutcome as Error).name).toBe("LockLeaseLostError");
      expect((lockOutcome as Error).message).toMatch(/lease/);
    } finally {
      release();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// B-W7-63: removeIfStale swallowed its own failures - a stale lock that
// could not be inspected/cleared (EACCES, ...) burned every retry and
// surfaced only as the generic "Failed to acquire lock".
describe("B-W7-63: an unstale-able lock fails with the true cause, not the generic error", () => {
  test("an unreadable stale lock rejects typed naming the inspection failure", async () => {
    const dir = createTestDir();
    const targetPath = join(dir, "resource");
    const lockPath = `${targetPath}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    const leasePath = join(lockPath, "owner-canary");
    await fs.writeFile(leasePath, "canary", "utf-8");
    const stale = new Date(Date.now() - 120_000);
    await fs.utimes(leasePath, stale, stale);
    await fs.utimes(lockPath, stale, stale);

    try {
      await fs.chmod(lockPath, 0o000);
      let caught: unknown;
      try {
        await withDirectoryLock(targetPath, async () => {}, {
          staleMs: 60_000,
          retryDelayMs: 1,
          retries: 0,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).toBe("LockAcquisitionError");
      expect((caught as Error).message).toMatch(/stale lock/);
      expect((caught as Error).message).not.toBe(`Failed to acquire lock for ${targetPath}`);
    } finally {
      await fs.chmod(lockPath, 0o700);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("the guard: a stale-but-removable lock is still acquired normally", async () => {
    const dir = createTestDir();
    const targetPath = join(dir, "resource");
    const lockPath = `${targetPath}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    const leasePath = join(lockPath, "owner-canary");
    await fs.writeFile(leasePath, "canary", "utf-8");
    const stale = new Date(Date.now() - 120_000);
    await fs.utimes(leasePath, stale, stale);
    await fs.utimes(lockPath, stale, stale);

    try {
      let entered = false;
      await withDirectoryLock(targetPath, async () => { entered = true; }, {
        staleMs: 60_000,
        retryDelayMs: 1,
        retries: 3,
      });
      expect(entered).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// B-W7-64: isRevokedTokenResponse's catch -> false made a failed
// revocation check indistinguishable from "not revoked", and the 403
// fell through to success bookkeeping. A failed check is never "not
// revoked": it fails the attempt loud and never marks success.
describe("B-W7-64: a failed revocation check on a 403 never records success", () => {
  function createExecutor(toast: ExecutorDependencies["showToast"]) {
    return createExecutorForProvider("Codex", {
      handleRateLimitResponse: vi.fn(async () => {}),
      formatWaitTime: (ms) => `${ms}ms`,
      sleep: async () => {},
      showToast: toast,
      getAccountLabel: () => "Account",
    });
  }

  function createSingleManager(account: ManagedAccount) {
    return {
      getAccountCount: vi.fn(() => 1),
      refresh: vi.fn(async () => {}),
      selectAccount: vi.fn(async () => account),
      markSuccess: vi.fn(async () => {}),
      markSuccessAtRevision: vi.fn(async () => {}),
      markAuthFailure: vi.fn(async () => {}),
      markRevoked: vi.fn(async () => {}),
      hasAnyUsableAccount: vi.fn(() => true),
      getMinWaitTime: vi.fn(() => 0),
    };
  }

  test("an unreadable 403 body rejects the attempt loud - no markSuccess, no silent false", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const account = createManagedAccount();
    const manager = createSingleManager(account);
    const erroringBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("canary-body-read-failure"));
      },
    });
    const factory = {
      getRuntime: async () => ({
        fetch: async () => new Response(erroringBody, { status: 403 }),
      }),
      invalidate: vi.fn(),
    };
    const { executeWithAccountRotation } = createExecutor(async () => {});

    await expect(
      executeWithAccountRotation(manager, factory, createMockClient(), "https://api.example.com"),
    ).rejects.toThrow();

    expect(manager.markSuccessAtRevision).not.toHaveBeenCalled();
    expect(manager.markAuthFailure).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/revocation check failed/i);
    vi.restoreAllMocks();
  });

  test("a first-pass non-revoked 403 surfaces loud before its success bookkeeping", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const account = createManagedAccount();
    const manager = createSingleManager(account);
    const factory = {
      getRuntime: async () => ({
        fetch: async () => jsonResponse(403, { error: "forbidden" }),
      }),
      invalidate: vi.fn(),
    };
    const { executeWithAccountRotation } = createExecutor(async () => {});

    const response = await executeWithAccountRotation(
      manager,
      factory,
      createMockClient(),
      "https://api.example.com",
    );

    expect(response.status).toBe(403);
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/403/);
    expect(logged).toMatch(/not recognized as a revocation/i);
    vi.restoreAllMocks();
  });
});

// B-W7-65: a uuid-less (corrupt) account row silently burned retry
// iterations - the rotation skipped it without a trace and the exhausted
// summary blamed "auth errors, rate limits, or token issues".
describe("B-W7-65: a uuid-less account row surfaces loud and names itself in the exhausted summary", () => {
  test("the skip is logged, toasted, and counted in the exhausted message", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const toasts: Array<string> = [];
    const account = createManagedAccount({ uuid: undefined });
    const manager = {
      getAccountCount: vi.fn(() => 1),
      refresh: vi.fn(async () => {}),
      selectAccount: vi.fn(async () => account),
      markSuccess: vi.fn(async () => {}),
      markSuccessAtRevision: vi.fn(async () => {}),
      markAuthFailure: vi.fn(async () => {}),
      markRevoked: vi.fn(async () => {}),
      hasAnyUsableAccount: vi.fn(() => true),
      getMinWaitTime: vi.fn(() => 0),
    };
    const factory = {
      getRuntime: async () => ({
        fetch: async () => jsonResponse(200, { ok: true }),
      }),
      invalidate: vi.fn(),
    };
    const { executeWithAccountRotation } = createExecutorForProvider("Codex", {
      handleRateLimitResponse: vi.fn(async () => {}),
      formatWaitTime: (ms) => `${ms}ms`,
      sleep: async () => {},
      showToast: async (_client, message) => { toasts.push(message); },
      getAccountLabel: () => "Account",
    });

    await expect(
      executeWithAccountRotation(manager, factory, createMockClient(), "https://api.example.com"),
    ).rejects.toThrow(/corrupt account row/);

    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/uuid-less/);
    expect(toasts.join("\n")).toMatch(/corrupt/i);
    vi.restoreAllMocks();
  });
});

// B-W7-68: addAccount's no-op paths were silent - a missing refresh
// token or a duplicate resolved as if the add happened, forcing callers
// into count-comparison probes. The API now reports its outcome typed.
describe("B-W7-68: addAccount never silently no-ops", () => {
  beforeEach(async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    setAccountsFilename(ACCOUNTS_FILE);
    initCoreConfig(CONFIG_FILE);
    resetConfigCache();
    await loadConfig();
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

  test("an add without a refresh token rejects typed", async () => {
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      // Required deps; these tests never reach the refresh/expiry paths, so the stubs are never invoked.
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
    });
    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-bw768"));

    let caught: unknown;
    try {
      await manager.addAccount({ type: "oauth", refresh: "", access: "access-x", expires: Date.now() + 1000 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("AddAccountError");
  });

  test("a duplicate refresh token resolves not-added and logs loud", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      // Required deps; these tests never reach the refresh/expiry paths, so the stubs are never invoked.
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
    });
    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-bw768-dup"));

    const result = await manager.addAccount(createAuth("seed-bw768-dup"));

    expect(result).toMatchObject({ added: false, reason: "duplicate-refresh-token" });
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/NOT applied/);
    vi.restoreAllMocks();
  });

  test("a store-level duplicate (unknown to the manager cache) resolves not-added and logs loud", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      // Required deps; these tests never reach the refresh/expiry paths, so the stubs are never invoked.
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
    });
    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-bw768-store"));
    // A row the manager's cache has never seen, holding the refresh token
    // the caller is about to add.
    await store.mutateStorage((storage) => {
      storage.accounts.push(createStoredAccount("raw-dup-1", "canary-store-dup-token"));
    });

    const result = await manager.addAccount(createAuth("canary-store-dup-token"));

    expect(result).toMatchObject({ added: false, reason: "store-duplicate" });
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/NOT applied/);
    vi.restoreAllMocks();
  });

  test("the store's addAccount reports whether it inserted", async () => {
    const store = new AccountStore();
    const inserted = await store.addAccount(createStoredAccount("store-bool-1", "canary-store-bool"));
    expect(inserted).toBe(true);

    const duplicate = await store.addAccount(createStoredAccount("store-bool-2", "canary-store-bool"));
    expect(duplicate).toBe(false);
  });

  test("the guard: a genuine add resolves added with the new uuid", async () => {
    const AccountManager = createAccountManagerForProvider({
      providerAuthId: "openai",
      // Required deps; these tests never reach the refresh/expiry paths, so the stubs are never invoked.
      isTokenExpired: () => false,
      refreshToken: async () => ({ ok: false, permanent: false }),
    });
    const store = new AccountStore();
    const manager = await AccountManager.create(store, createAuth("seed-bw768-guard"));

    const result = await manager.addAccount(createAuth("fresh-bw768-guard"));
    expect(result).toMatchObject({ added: true });
    expect(manager.getAccounts().length).toBe(2);
  });
});
