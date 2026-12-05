import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as oauthModule from "../src/oauth";
import { handleAuthorize, needsResetCreditAccountIdRefresh, PersistFallbackError } from "../src/auth-handler";
import { AccountManager } from "../src/account-manager";
import { ACCOUNTS_FILENAME } from "../src/constants";
import { AccountStore } from "../src/account-store";
import { CorruptStorageError } from "opencode-multi-account-core";
import { buildFakeJwt, createMockClient, setupTestEnv } from "./helpers";
import type { TokenResponse } from "../src/types";

const FALLBACK_TOKEN_RESPONSE: TokenResponse = {
  refresh_token: "refresh-fallback-oauth",
  access_token: buildFakeJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_fallback" },
  }),
  expires_in: 3600,
};

describe("reset credit auth handling", () => {
  it("refreshes identity when a reset-credit account lacks a usable account id", () => {
    expect(needsResetCreditAccountIdRefresh({
      accessToken: "opaque-valid-access-token",
    })).toBe(true);
  });

  it("keeps existing access tokens when the account id can already be resolved", () => {
    expect(needsResetCreditAccountIdRefresh({
      accountId: "acct_stored",
      accessToken: "opaque-valid-access-token",
    })).toBe(false);

    expect(needsResetCreditAccountIdRefresh({
      accessToken: buildFakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_jwt" } }),
    })).toBe(false);
  });
});

describe("fallback persist after OAuth (B-W7-05)", () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn<typeof console, "log">>;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockOAuthSuccess(): void {
    vi.spyOn(oauthModule, "startOAuthServer").mockResolvedValue({
      port: 1455,
      redirectUri: "http://localhost:1455/auth/callback",
    });
    vi.spyOn(oauthModule, "waitForOAuthCallback").mockResolvedValue(FALLBACK_TOKEN_RESPONSE);
  }

  it("surfaces a typed partial failure and never prints Account saved when the fallback store write fails", async () => {
    const { dir, cleanup } = await setupTestEnv();
    try {
      consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const storagePath = join(dir, ACCOUNTS_FILENAME);
      const corruptBytes = Buffer.from("{ this-is-not-valid-json", "utf-8");
      await fs.writeFile(storagePath, corruptBytes);

      mockOAuthSuccess();

      const flow = await handleAuthorize(null, undefined, createMockClient());
      const error: unknown = await flow.callback().then(
        () => null,
        (rejected: unknown) => rejected,
      );

      expect(error).toBeInstanceOf(PersistFallbackError);
      if (!(error instanceof PersistFallbackError)) {
        throw new Error("Expected PersistFallbackError");
      }
      expect(error.accountId).toBe("acct_fallback");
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

  it("prints Account saved and stores the account when the fallback persist succeeds", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      mockOAuthSuccess();

      const flow = await handleAuthorize(null, undefined, createMockClient());
      const callbackResult = await flow.callback();
      expect(callbackResult.type).toBe("success");

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(loggedMessages.some((msg) => msg.includes("Account saved."))).toBe(true);

      const storage = await new AccountStore().load();
      expect(storage.accounts).toHaveLength(1);
      expect(storage.accounts[0]).toMatchObject({
        accountId: "acct_fallback",
        refreshToken: "refresh-fallback-oauth",
      });
      expect(storage.activeAccountUuid).toBe(storage.accounts[0]?.uuid);
    } finally {
      await cleanup();
    }
  });
});

describe("typed outcome consumption at the addAccount callers (B-W7-68 caller migration)", () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn<typeof console, "log">>;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockOAuthSuccess(refreshToken: string): void {
    vi.spyOn(oauthModule, "startOAuthServer").mockResolvedValue({
      port: 1455,
      redirectUri: "http://localhost:1455/auth/callback",
    });
    vi.spyOn(oauthModule, "waitForOAuthCallback").mockResolvedValue({
      refresh_token: refreshToken,
      access_token: buildFakeJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_canary" },
      }),
      expires_in: 3600,
    });
  }

  it("reports the duplicate honestly instead of success-by-count when the typed outcome says not-added", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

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

      mockOAuthSuccess("canary-1a2b3c4d");

      const flow = await handleAuthorize(lyingManager as never, undefined, createMockClient());
      await flow.callback();

      const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
      expect(lyingManager.addAccount).toHaveBeenCalledTimes(1);
      expect(loggedMessages.some((msg) => msg.includes("✅ Account added"))).toBe(false);
      expect(loggedMessages.some((msg) => msg.includes("already exists"))).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it("never prints Account saved and leaves the pool untouched when the fallback insert no-ops on a concurrent duplicate", async () => {
    const { dir, cleanup } = await setupTestEnv();
    try {
      consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      // A concurrent writer already stored these credentials; the fallback
      // persist's insert must come back as an honest no-op (the store's
      // boolean), not a claimed save.
      const now = Date.now();
      const seededStore = new AccountStore();
      await seededStore.addAccount({
        uuid: "canary-uuid-seed",
        refreshToken: "canary-2b3c4d5e",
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

      mockOAuthSuccess("canary-2b3c4d5e");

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
      expect(dir).toBeDefined();
    } finally {
      await cleanup();
    }
  });

  it("still reports the add when the typed outcome says added", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      mockOAuthSuccess("canary-3c4d5e6f");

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
      expect(storage.accounts[0]?.refreshToken).toBe("canary-3c4d5e6f");
    } finally {
      await cleanup();
    }
  });

  it("reports the concurrent store duplicate honestly instead of success when the store already holds the refresh token", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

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
        refreshToken: "canary-4d5e6f70",
        accessToken: "canary-access-concurrent",
        expiresAt: now + 3_600_000,
        addedAt: now,
        lastUsed: now,
        enabled: true,
        planTier: "",
        consecutiveAuthFailures: 0,
        isAuthDisabled: false,
      });

      mockOAuthSuccess("canary-4d5e6f70");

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
