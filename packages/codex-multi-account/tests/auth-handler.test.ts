import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as oauthModule from "../src/oauth";
import { handleAuthorize, needsResetCreditAccountIdRefresh, PersistFallbackError } from "../src/auth-handler";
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
