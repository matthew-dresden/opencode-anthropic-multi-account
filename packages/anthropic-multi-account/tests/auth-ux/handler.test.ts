import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import * as anthropicOAuth from "../../src/oauth/anthropic-oauth";
import * as ansiModule from "../../src/auth-ux/menu/ansi";
import * as authMenuModule from "../../src/auth-ux/menu/menu";
import { handleAuthorize, PersistFallbackError } from "../../src/auth-ux/handler";
import { AccountManager } from "../../src/accounts/manager";
import { AccountStore } from "../../src/accounts/store";
import { ACCOUNTS_FILENAME } from "../../src/shared/constants";
import { CorruptStorageError } from "opencode-multi-account-core";
import { createMockClient, setupTestEnv } from "../helpers";

describe("auth-handler", () => {
  let ttySpy: ReturnType<typeof vi.spyOn<typeof ansiModule, "isTTY">>;
  let consoleLogSpy: ReturnType<typeof vi.spyOn<typeof console, "log">>;

  beforeEach(() => {
    ttySpy = vi.spyOn(ansiModule, "isTTY").mockReturnValue(false);
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("starts pi-ai flow and returns completed callback result without exposing auth url", async () => {
    const AUTH_URL = "https://pi.ai/oauth/authorize?code=test123";
    let loginSettled = false;
    const loginSpy = vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
      callbacks.onAuth({
        url: AUTH_URL,
        instructions: "Open the link in your browser to continue.",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      loginSettled = true;
      return {
        refreshToken: "refresh-token",
        accessToken: "access-token",
        expiresAt: Date.now() + 3_600_000,
      };
    });

    const flow = await handleAuthorize(null, undefined, createMockClient());
    expect(loginSettled).toBe(true);

    expect(flow.url).toBe("");
    expect(flow.instructions).toBe("");
    expect(flow.method).toBe("auto");

    const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
    const urlLogged = loggedMessages.some((msg) => msg.includes(AUTH_URL));
    expect(urlLogged).toBe(true);

    const callbackResult = await flow.callback();
    expect(callbackResult).toEqual({
      type: "success",
      refresh: "refresh-token",
      access: "access-token",
      expires: expect.any(Number),
    });

    const callbackResultAgain = await flow.callback();
    expect(callbackResultAgain).toEqual(callbackResult);
    expect(loginSpy).toHaveBeenCalledTimes(1);

  });

  test("syncs manager by adding account on callback success", async () => {
    const accounts: Array<{ refresh: string }> = [];
    const manager = {
      getAccounts: () => accounts,
      addAccount: vi.fn(async (auth: { refresh: string }) => {
        accounts.push({ refresh: auth.refresh });
        // The typed outcome contract (B-W7-68): the caller consumes the
        // result, so the double reports the add honestly.
        return { added: true as const, uuid: "canary-uuid-added" };
      }),
    };

    vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
      callbacks.onAuth({ url: "https://pi.ai/oauth/authorize?code=mgr", instructions: "Authorize to continue." });
      return {
        refreshToken: "refresh-added",
        accessToken: "access-added",
        expiresAt: Date.now() + 3_600_000,
      };
    });

    const flow = await handleAuthorize(manager as unknown as null, undefined, createMockClient());
    expect(flow.url).toBe("");
    expect(flow.instructions).toBe("");
    const callbackResult = await flow.callback();

    expect(callbackResult.type).toBe("success");
    expect(manager.addAccount).toHaveBeenCalledTimes(1);
    expect(accounts).toHaveLength(1);

  });

  test("persists fallback account email on callback success", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
        callbacks.onAuth({ url: "https://pi.ai/oauth/authorize?code=fallback", instructions: "Authorize to continue." });
        return {
          refreshToken: "refresh-fallback",
          accessToken: "access-fallback",
          expiresAt: Date.now() + 3_600_000,
          email: "fallback@example.com",
        };
      });

      const flow = await handleAuthorize(null, undefined, createMockClient());
      const callbackResult = await flow.callback();
      expect(callbackResult.type).toBe("success");

      const storage = await new AccountStore().load();
      expect(storage.accounts).toHaveLength(1);
      expect(storage.accounts[0]).toMatchObject({
        email: "fallback@example.com",
        refreshToken: "refresh-fallback",
      });
    } finally {
      await cleanup();
    }
  });

  test("returns failed flow when pi-ai flow cannot start", async () => {
    vi.spyOn(anthropicOAuth, "loginWithOAuth").mockRejectedValue(new Error("oauth init failed"));

    const flow = await handleAuthorize(null, undefined, createMockClient());

    expect(flow.url).toBe("");
    expect(flow.instructions).toBe("Failed to start OAuth flow: oauth init failed");
    const callbackResult = await flow.callback();
    expect(callbackResult).toEqual({ type: "failed" });

  });

  test("surfaces the real OAuth start failure cause in the failed flow result (B-W7-56)", async () => {
    vi.spyOn(anthropicOAuth, "loginWithOAuth").mockRejectedValue(
      new Error("authorize probe gate refused the flow"),
    );

    const flow = await handleAuthorize(null, undefined, createMockClient());

    expect(flow.instructions).toBe(
      "Failed to start OAuth flow: authorize probe gate refused the flow",
    );
    await expect(flow.callback()).resolves.toEqual({ type: "failed" });
  });

  test("redacts credential-shaped fragments from the surfaced OAuth start failure (B-W7-56)", async () => {
    vi.spyOn(anthropicOAuth, "loginWithOAuth").mockRejectedValue(
      new Error("token endpoint refused Bearer canary-b1e7c0de"),
    );

    const flow = await handleAuthorize(null, undefined, createMockClient());

    expect(flow.instructions).toContain("Bearer [REDACTED]");
    expect(flow.instructions).not.toContain("canary-b1e7c0de");
    expect(flow.instructions).toContain("Failed to start OAuth flow:");
  });

  test("surfaces non-Error rejections from the OAuth start failure too (B-W7-56)", async () => {
    vi.spyOn(anthropicOAuth, "loginWithOAuth").mockRejectedValue("probe rejected as a bare string");

    const flow = await handleAuthorize(null, undefined, createMockClient());

    expect(flow.instructions).toBe(
      "Failed to start OAuth flow: probe rejected as a bare string",
    );
  });

  test("check quotas persists permanent refresh failures and disables invalid account", async () => {
    ttySpy.mockReturnValue(true);

    const account = {
      index: 0,
      uuid: "dead-uuid",
      email: "dead@example.com",
      accessToken: "expired-access",
      refreshToken: "stale-refresh",
      expiresAt: Date.now() - 1_000,
      enabled: true,
      isAuthDisabled: false,
      authDisabledReason: undefined as string | undefined,
      consecutiveAuthFailures: 0,
      addedAt: Date.now() - 5_000,
      lastUsed: Date.now() - 1_000,
    };

    let accounts = [account];
    const manager = {
      getAccounts: vi.fn(() => accounts),
      setClient: vi.fn(),
      ensureValidToken: vi.fn(async () => ({ ok: false, permanent: true })),
      markAuthFailure: vi.fn(async () => {
        accounts = [{
          ...account,
          isAuthDisabled: true,
          authDisabledReason: "refresh failed permanently",
          consecutiveAuthFailures: 3,
        }];
      }),
      refresh: vi.fn(async () => {}),
    };

    vi.spyOn(authMenuModule, "showAuthMenu")
      .mockResolvedValueOnce({ type: "check-quotas" })
      .mockResolvedValueOnce({ type: "cancel" });
    const printQuotaErrorSpy = vi.spyOn(authMenuModule, "printQuotaError").mockImplementation(() => {});

    const flow = await handleAuthorize(manager as never, {}, createMockClient());

    expect(manager.ensureValidToken).toHaveBeenCalledWith("dead-uuid", expect.anything());
    expect(manager.markAuthFailure).toHaveBeenCalledWith(
      "dead-uuid",
      { ok: false, permanent: true },
      account,
    );
    expect(printQuotaErrorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ authDisabledReason: "refresh failed permanently" }),
      "refresh failed permanently (refresh failed)",
    );
    expect(flow.instructions).toBe("Authentication cancelled");

  });

  test("check quotas prints updated auth-disabled reason after transient refresh failure", async () => {
    ttySpy.mockReturnValue(true);

    const updatedAccount = {
      index: 0,
      uuid: "disabled-uuid",
      email: "disabled@example.com",
      accessToken: "expired-access",
      refreshToken: "stale-refresh",
      expiresAt: Date.now() - 1_000,
      enabled: true,
      isAuthDisabled: true,
      authDisabledReason: "3 consecutive auth failures",
      consecutiveAuthFailures: 3,
      addedAt: Date.now() - 5_000,
      lastUsed: Date.now() - 1_000,
    };

    const manager = {
      getAccounts: vi.fn(() => [updatedAccount]),
      setClient: vi.fn(),
      ensureValidToken: vi.fn(async () => ({ ok: false, permanent: false })),
      markAuthFailure: vi.fn(async () => {}),
      refresh: vi.fn(async () => {}),
    };

    vi.spyOn(authMenuModule, "showAuthMenu")
      .mockResolvedValueOnce({ type: "check-quotas" })
      .mockResolvedValueOnce({ type: "cancel" });
    const printQuotaErrorSpy = vi.spyOn(authMenuModule, "printQuotaError").mockImplementation(() => {});

    await handleAuthorize(manager as never, {}, createMockClient());

    expect(manager.markAuthFailure).toHaveBeenCalledWith(
      "disabled-uuid",
      { ok: false, permanent: false },
      updatedAccount,
    );
    expect(printQuotaErrorSpy).toHaveBeenCalledWith(updatedAccount, "3 consecutive auth failures (refresh failed)");

  });

  test("surfaces a typed partial failure instead of Account saved when the fallback store write fails (B-W7-06)", async () => {
    const { dir, cleanup } = await setupTestEnv();
    try {
      const storagePath = join(dir, ACCOUNTS_FILENAME);
      const corruptBytes = Buffer.from("{ this-is-not-valid-json", "utf-8");
      await fs.writeFile(storagePath, corruptBytes);

      vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
        callbacks.onAuth({ url: "https://pi.ai/oauth/authorize?code=corrupt", instructions: "Authorize to continue." });
        return {
          refreshToken: "refresh-fallback-corrupt",
          accessToken: "access-fallback-corrupt",
          expiresAt: Date.now() + 3_600_000,
          email: "fallback-corrupt@example.com",
        };
      });

      const flow = await handleAuthorize(null, undefined, createMockClient());
      const error: unknown = await flow.callback().then(
        () => null,
        (rejected: unknown) => rejected,
      );

      expect(error).toBeInstanceOf(PersistFallbackError);
      if (!(error instanceof PersistFallbackError)) {
        throw new Error("Expected PersistFallbackError");
      }
      expect(error.email).toBe("fallback-corrupt@example.com");
      expect(error.message).toContain("authenticated but NOT stored");
      expect(error.message).toContain("Re-run the login");
      expect(error.cause).toBeInstanceOf(CorruptStorageError);

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(loggedMessages.some((msg) => msg.includes("Account saved."))).toBe(false);

      const after = await fs.readFile(storagePath);
      expect(after.equals(corruptBytes)).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("prints Account saved and stores the account when the fallback persist succeeds (B-W7-06)", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
        callbacks.onAuth({ url: "https://pi.ai/oauth/authorize?code=fallback-saved", instructions: "Authorize to continue." });
        return {
          refreshToken: "refresh-fallback-saved",
          accessToken: "access-fallback-saved",
          expiresAt: Date.now() + 3_600_000,
          email: "fallback-saved@example.com",
        };
      });

      const flow = await handleAuthorize(null, undefined, createMockClient());
      const callbackResult = await flow.callback();
      expect(callbackResult.type).toBe("success");

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(loggedMessages.some((msg) => msg.includes("Account saved."))).toBe(true);

      const storage = await new AccountStore().load();
      expect(storage.accounts).toHaveLength(1);
      expect(storage.accounts[0]).toMatchObject({
        email: "fallback-saved@example.com",
        refreshToken: "refresh-fallback-saved",
      });
      expect(storage.activeAccountUuid).toBe(storage.accounts[0]?.uuid);
    } finally {
      await cleanup();
    }
  });

  test("reports the duplicate honestly instead of success-by-count when the typed outcome says not-added (B-W7-68 caller migration)", async () => {
    vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
      callbacks.onAuth({ url: "https://example.com/oauth/authorize?code=canary", instructions: "Authorize to continue." });
      return {
        refreshToken: "canary-5e6f7081",
        accessToken: "canary-access-dup",
        expiresAt: Date.now() + 3_600_000,
      };
    });

    // A manager whose getAccounts() count grows even though the typed
    // outcome says nothing was added (cache drift / concurrent writer).
    // The caller must trust the outcome, never the count delta.
    const existing = { uuid: "canary-uuid-existing", refreshToken: "canary-1a2b3c4d" };
    const lyingManager = {
      getAccounts: vi.fn()
        .mockReturnValueOnce([existing])
        .mockReturnValueOnce([existing, { ...existing, uuid: "canary-uuid-phantom" }]),
      addAccount: vi.fn(async () => ({
        added: false as const,
        reason: "duplicate-refresh-token" as const,
        existingUuid: "canary-uuid-existing",
      })),
    };

    const flow = await handleAuthorize(lyingManager as never, undefined, createMockClient());
    await flow.callback();

    const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
    expect(lyingManager.addAccount).toHaveBeenCalledTimes(1);
    expect(loggedMessages.some((msg) => msg.includes("✅ Account added"))).toBe(false);
    expect(loggedMessages.some((msg) => msg.includes("already exists"))).toBe(true);
  });

  test("discriminates credentials-replaced from a duplicate when the typed outcome says the credentials were replaced (B-W7-68 caller migration)", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      const manager = await AccountManager.create(new AccountStore(), {
        type: "oauth",
        refresh: "",
        access: "",
        expires: 0,
      }, createMockClient());

      await manager.addAccount({
        type: "oauth",
        refresh: "canary-6f708192",
        access: "canary-access-seeded",
        expires: Date.now() + 3_600_000,
      }, "operator@example.com");

      vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
        callbacks.onAuth({ url: "https://example.com/oauth/authorize?code=canary-replaced", instructions: "Authorize to continue." });
        return {
          refreshToken: "canary-7081a2b3",
          accessToken: "canary-access-replaced",
          expiresAt: Date.now() + 3_600_000,
          email: "operator@example.com",
        };
      });

      const flow = await handleAuthorize(manager, undefined, createMockClient());
      await flow.callback();

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(loggedMessages.some((msg) => msg.includes("already exists"))).toBe(false);
      expect(loggedMessages.some((msg) => msg.includes("Credentials updated"))).toBe(true);

      const storage = await new AccountStore().load();
      expect(storage.accounts).toHaveLength(1);
      // The replacement really happened on the stored row.
      expect(storage.accounts[0]?.refreshToken).toBe("canary-7081a2b3");
    } finally {
      await cleanup();
    }
  });

  test("never prints Account saved and leaves the pool untouched when the fallback insert no-ops on a concurrent duplicate (B-W7-68 caller migration)", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      // A concurrent writer already stored these credentials; the fallback
      // persist's insert must come back as an honest no-op (the store's
      // boolean), not a claimed save.
      const now = Date.now();
      const seededStore = new AccountStore();
      await seededStore.addAccount({
        uuid: "canary-uuid-seed",
        email: "operator@example.com",
        refreshToken: "canary-8192a3b4",
        accessToken: "canary-access-seed",
        expiresAt: now + 3_600_000,
        addedAt: now,
        lastUsed: now,
        enabled: true,
        planTier: "",
        consecutiveAuthFailures: 0,
        isAuthDisabled: false,
      });
      await seededStore.setActiveUuid("canary-uuid-seed");

      vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
        callbacks.onAuth({ url: "https://example.com/oauth/authorize?code=canary-noop", instructions: "Authorize to continue." });
        return {
          refreshToken: "canary-8192a3b4",
          accessToken: "canary-access-noop",
          expiresAt: Date.now() + 3_600_000,
          email: "operator@example.com",
        };
      });

      const flow = await handleAuthorize(null, undefined, createMockClient());
      await flow.callback();

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(loggedMessages.some((msg) => msg.includes("Account saved."))).toBe(false);
      expect(loggedMessages.some((msg) => msg.includes("already exists"))).toBe(true);

      const storage = await new AccountStore().load();
      expect(storage.accounts).toHaveLength(1);
      expect(storage.accounts[0]?.uuid).toBe("canary-uuid-seed");
      // The active pointer must never move to the never-inserted row.
      expect(storage.activeAccountUuid).toBe("canary-uuid-seed");
    } finally {
      await cleanup();
    }
  });

  test("still reports the add when the typed outcome says added (B-W7-68 caller migration)", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
        callbacks.onAuth({ url: "https://example.com/oauth/authorize?code=canary-added", instructions: "Authorize to continue." });
        return {
          refreshToken: "canary-92a3b4c5",
          accessToken: "canary-access-added",
          expiresAt: Date.now() + 3_600_000,
        };
      });

      const manager = await AccountManager.create(new AccountStore(), {
        type: "oauth",
        refresh: "",
        access: "",
        expires: 0,
      }, createMockClient());

      const flow = await handleAuthorize(manager, undefined, createMockClient());
      await flow.callback();

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(loggedMessages.some((msg) => msg.includes("✅ Account added to multi-auth pool (1 total)."))).toBe(true);

      const storage = await new AccountStore().load();
      expect(storage.accounts).toHaveLength(1);
      expect(storage.accounts[0]?.refreshToken).toBe("canary-92a3b4c5");
    } finally {
      await cleanup();
    }
  });

  test("reports the concurrent store duplicate honestly instead of success when the store already holds the refresh token (B-W7-68 caller migration)", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      // The manager's cache is created before a concurrent process stores
      // the same refresh token; the caller must surface the typed
      // store-duplicate no-op, not a count-derived success.
      const manager = await AccountManager.create(new AccountStore(), {
        type: "oauth",
        refresh: "",
        access: "",
        expires: 0,
      }, createMockClient());

      const now = Date.now();
      const concurrent = new AccountStore();
      await concurrent.addAccount({
        uuid: "canary-uuid-concurrent",
        refreshToken: "canary-a3b4c5d6",
        accessToken: "canary-access-concurrent",
        expiresAt: now + 3_600_000,
        addedAt: now,
        lastUsed: now,
        enabled: true,
        planTier: "",
        consecutiveAuthFailures: 0,
        isAuthDisabled: false,
      });

      vi.spyOn(anthropicOAuth, "loginWithOAuth").mockImplementation(async (callbacks) => {
        callbacks.onAuth({ url: "https://example.com/oauth/authorize?code=canary-concurrent", instructions: "Authorize to continue." });
        return {
          refreshToken: "canary-a3b4c5d6",
          accessToken: "canary-access-concurrent",
          expiresAt: Date.now() + 3_600_000,
        };
      });

      const flow = await handleAuthorize(manager, undefined, createMockClient());
      await flow.callback();

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(loggedMessages.some((msg) => msg.includes("✅ Account added"))).toBe(false);
      expect(loggedMessages.some((msg) => msg.includes("already exists"))).toBe(true);

      const storage = await new AccountStore().load();
      expect(storage.accounts).toHaveLength(1);
      expect(storage.accounts[0]?.uuid).toBe("canary-uuid-concurrent");
    } finally {
      await cleanup();
    }
  });
});
