import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { setupTestEnv } from "./helpers";
import { AccountStore } from "../src/account-store";
import { isAuthMigrationReadError, migrateFromAuthJson } from "../src/auth-migration";

describe("migrateFromAuthJson", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let store: AccountStore;

  beforeEach(async () => {
    const env = await setupTestEnv();
    dir = env.dir;
    cleanup = env.cleanup;
    store = new AccountStore();
  });

  afterEach(async () => {
    await cleanup();
  });

  function writeAuthJson(data: Record<string, unknown>): Promise<void> {
    return fs.writeFile(join(dir, "auth.json"), JSON.stringify(data), "utf-8");
  }

  it("returns false when storage already has accounts", async () => {
    const now = Date.now();
    await store.addAccount({
      uuid: "existing-uuid",
      refreshToken: "existing-refresh",
      accessToken: "existing-access",
      expiresAt: now + 3_600_000,
      addedAt: now,
      lastUsed: now,
      enabled: true,
      planTier: "",
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    });

    await writeAuthJson({
      anthropic: { type: "oauth", refresh: "rt_existing", access: "at_existing", expires: 9999999999 },
    });

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(false);
  });

  it("returns false when auth.json does not exist", async () => {
    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(false);
  });

  it("returns false when auth.json has no matching provider key", async () => {
    await writeAuthJson({ openai: { type: "oauth", refresh: "rt_openai", access: "at_openai", expires: 9999999999 } });

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(false);
  });

  it("returns false when credential is not oauth type", async () => {
    await writeAuthJson({ anthropic: { type: "api_key", key: "sk-ant-xxx" } });

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(false);
  });

  it("returns false when credential has no refresh token", async () => {
    await writeAuthJson({ anthropic: { type: "oauth", access: "at_only", expires: 9999999999 } });

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(false);
  });

  it("returns false when credential has empty refresh token", async () => {
    await writeAuthJson({ anthropic: { type: "oauth", refresh: "", access: "at_empty", expires: 9999999999 } });

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(false);
  });

  // B-W7-70: a corrupt auth.json is NOT "nothing to migrate" - the file
  // exists and may hold real credentials, so swallowing the corruption
  // into `false` strands the user's credential at first use with zero
  // signal. File-level corruption fails typed; entry-level gaps (no
  // matching provider key, non-oauth entry, empty refresh) stay the
  // legitimate `false` contract.
  it("rejects typed when auth.json contains invalid JSON", async () => {
    await fs.writeFile(join(dir, "auth.json"), "not valid json {{{", "utf-8");

    let caught: unknown;
    try {
      await migrateFromAuthJson("anthropic", store);
    } catch (error) {
      caught = error;
    }
    expect(isAuthMigrationReadError(caught)).toBe(true);
    if (!isAuthMigrationReadError(caught)) return;
    expect(caught.reason).toBe("corrupt");
    expect(caught.message).toMatch(/auth\.json/);
    expect(caught.message).toMatch(/nothing to migrate/);
    expect(caught.path).toBe(join(dir, "auth.json"));
    const storage = await store.load();
    expect(storage.accounts).toHaveLength(0);
  });

  it("rejects typed when auth.json holds JSON that is not an object", async () => {
    await fs.writeFile(join(dir, "auth.json"), '["not","an","auth","object"]', "utf-8");

    let caught: unknown;
    try {
      await migrateFromAuthJson("anthropic", store);
    } catch (error) {
      caught = error;
    }
    expect(isAuthMigrationReadError(caught)).toBe(true);
    if (!isAuthMigrationReadError(caught)) return;
    expect(caught.reason).toBe("corrupt");
  });

  it("rejects typed when auth.json exists but is unreadable (EACCES)", async () => {
    const authPath = join(dir, "auth.json");
    await fs.writeFile(authPath, JSON.stringify({
      anthropic: { type: "oauth", refresh: "rt_locked", access: "at_locked", expires: 1700000000000 },
    }), "utf-8");

    try {
      await fs.chmod(authPath, 0o000);
      let caught: unknown;
      try {
        await migrateFromAuthJson("anthropic", store);
      } catch (error) {
        caught = error;
      }
      expect(isAuthMigrationReadError(caught)).toBe(true);
      if (!isAuthMigrationReadError(caught)) return;
      expect(caught.reason).toBe("unreadable");
      expect(caught.code).toBe("EACCES");
    } finally {
      await fs.chmod(authPath, 0o600);
    }
  });

  it("still returns false when auth.json is simply missing (the fresh path, unchanged)", async () => {
    const result = await migrateFromAuthJson("anthropic", store);
    expect(result).toBe(false);
  });

  it("imports credential when storage is empty and auth.json has valid cred", async () => {
    await writeAuthJson({
      anthropic: { type: "oauth", refresh: "rt_migrate", access: "at_migrate", expires: 1700000000000 },
    });

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(true);

    const storage = await store.load();
    expect(storage.accounts).toHaveLength(1);
  });

  it("imported account has correct fields", async () => {
    await writeAuthJson({
      anthropic: { type: "oauth", refresh: "rt_fields", access: "at_fields", expires: 1700000000000 },
    });

    await migrateFromAuthJson("anthropic", store);

    const storage = await store.load();
    const account = storage.accounts[0]!;

    expect(account.refreshToken).toBe("rt_fields");
    expect(account.accessToken).toBe("at_fields");
    expect(account.expiresAt).toBe(1700000000000);
    expect(account.uuid).toBeDefined();
    expect(account.enabled).toBe(true);
    expect(account.consecutiveAuthFailures).toBe(0);
    expect(account.isAuthDisabled).toBe(false);
  });

  it("imported account is set as active", async () => {
    await writeAuthJson({
      anthropic: { type: "oauth", refresh: "rt_active", access: "at_active", expires: 1700000000000 },
    });

    await migrateFromAuthJson("anthropic", store);

    const storage = await store.load();
    const account = storage.accounts[0]!;

    expect(storage.activeAccountUuid).toBe(account.uuid);
  });

  it("works with openai provider key", async () => {
    await writeAuthJson({
      openai: { type: "oauth", refresh: "rt_openai", access: "at_openai", expires: 1700000000000 },
    });

    const result = await migrateFromAuthJson("openai", store);

    expect(result).toBe(true);

    const storage = await store.load();
    expect(storage.accounts).toHaveLength(1);
    expect(storage.accounts[0]!.refreshToken).toBe("rt_openai");
  });

  it("handles credential without optional access and expires fields", async () => {
    await writeAuthJson({
      anthropic: { type: "oauth", refresh: "rt_minimal" },
    });

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(true);

    const storage = await store.load();
    const account = storage.accounts[0]!;

    expect(account.refreshToken).toBe("rt_minimal");
    expect(account.accessToken).toBeUndefined();
    expect(account.expiresAt).toBeUndefined();
  });

  it("reports no import when the store no-ops the insert on a concurrent duplicate", async () => {
    await writeAuthJson({
      anthropic: { type: "oauth", refresh: "canary-b4c5d6e7", access: "canary-at-race", expires: 9999999999 },
    });

    // Simulate the concurrent writer: between the empty-store check at the
    // top of migrateFromAuthJson and the insert, another process (a second,
    // real AccountStore) stores the same refresh token. The migration's
    // insert must then come back as the store's honest no-op and the
    // migration must report no import instead of success.
    const originalAddAccount = store.addAccount.bind(store);
    store.addAccount = async (account) => {
      const rival = new AccountStore();
      await rival.addAccount(account);
      return originalAddAccount(account);
    };

    const result = await migrateFromAuthJson("anthropic", store);

    expect(result).toBe(false);

    const storage = await store.load();
    expect(storage.accounts).toHaveLength(1);
    expect(storage.accounts[0]!.refreshToken).toBe("canary-b4c5d6e7");
    // The active pointer must never move to the never-inserted row; the
    // pool stays exactly as the winning concurrent writer left it.
    expect(storage.activeAccountUuid).toBeUndefined();
  });
});
