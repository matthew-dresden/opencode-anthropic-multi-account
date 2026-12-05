import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  anthropicOAuthTestExports,
  loginWithOAuth,
} from "../src/oauth/anthropic-oauth";
import {
  resetOAuthConfigDetectionForTest,
  setOAuthConfigDetectionOverridesForTest,
} from "../src/claude-code/oauth-config/detect";
import { setNodeTokenRequestRunnerForTest } from "../src/oauth/token-node-request";
import {
  resetClaudeIdentityForTest,
  setClaudeIdentityForTest,
} from "../src/claude-code/identity";
import { claudeCodeIntegration } from "../src/claude-code";
import { createMockClient, setupTestEnv } from "./helpers";

const { ClaudeMultiAuthPlugin } = await import("../src/index");

describe("identity and fingerprint silent degradations surface typed", () => {
  let cleanupEnv: (() => Promise<void>) | null = null;

  afterEach(async () => {
    setNodeTokenRequestRunnerForTest(null);
    setClaudeIdentityForTest(null);
    resetClaudeIdentityForTest();
    resetOAuthConfigDetectionForTest();
    vi.restoreAllMocks();
    if (cleanupEnv) {
      await cleanupEnv();
      cleanupEnv = null;
    }
  });

  describe("B-W7-54: the account identity persists on first login - continuity via persistence, not refusal", () => {
    function useTempHome(): string {
      const dir = mkdtempSync(join(tmpdir(), "b-w7d-54-home-"));
      const previousHome = process.env.HOME;
      process.env.HOME = dir;
      return dir;
    }

    function restoreHome(dir: string): void {
      rmSync(dir, { recursive: true, force: true });
    }

    let savedHome: string | undefined;

    async function driveLogin(
      callbacks: {
        onAuth: (info: { url: string; instructions?: string }) => void;
      },
      options: { tokenAccountUuid?: string } = {},
    ): Promise<unknown> {
      anthropicOAuthTestExports.setBrowserExecForTest((_command, callback) => {
        callback?.(null);
      });
      anthropicOAuthTestExports.setProfileFetcherForTest(async () => ({
        ok: true,
        data: { email: "b54@example.com", planTier: "max" },
      }));
      anthropicOAuthTestExports.setUsageFetcherForTest(async () => ({
        ok: false,
        reason: "not needed",
      }));
      setNodeTokenRequestRunnerForTest(async () => JSON.stringify({
        ok: true,
        body: JSON.stringify({
          access_token: "access-b54",
          refresh_token: "refresh-b54",
          expires_in: 3600,
          ...(options.tokenAccountUuid ? { account: { uuid: options.tokenAccountUuid } } : {}),
        }),
      }));

      return loginWithOAuth({
        onAuth: (info) => {
          const authorizeUrl = new URL(info.url);
          const redirectUri = authorizeUrl.searchParams.get("redirect_uri");
          const state = authorizeUrl.searchParams.get("state");
          void fetch(`${redirectUri}?code=canary-code-b54&state=${state}`, { redirect: "manual" });
          callbacks.onAuth(info);
        },
      });
    }

    test("two consecutive uuid-less logins land the SAME account uuid - the mint persists, it does not churn", async () => {
      setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
      const dir = mkdtempSync(join(tmpdir(), "b-w7d-54-continuity-"));
      savedHome = process.env.HOME;
      process.env.HOME = dir;

      try {
        const first = await driveLogin({ onAuth: () => {} }) as { accountUuid?: string; accountId?: string };
        const second = await driveLogin({ onAuth: () => {} }) as { accountUuid?: string; accountId?: string };

        expect(first.accountUuid).toBeTruthy();
        expect(second.accountUuid).toBe(first.accountUuid);
        expect(second.accountId).toBe(first.accountId);
      } finally {
        process.env.HOME = savedHome;
        restoreHome(dir);
      }
    });

    test("the minted uuid persists to the local identity store on first login", async () => {
      setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
      const dir = mkdtempSync(join(tmpdir(), "b-w7d-54-persist-"));
      savedHome = process.env.HOME;
      process.env.HOME = dir;

      try {
        const result = await driveLogin({ onAuth: () => {} }) as { accountUuid?: string };

        expect(result.accountUuid).toBeTruthy();
        const persisted = JSON.parse(readFileSync(join(dir, ".claude.json"), "utf-8")) as { accountUuid?: string };
        expect(persisted.accountUuid).toBe(result.accountUuid);
      } finally {
        process.env.HOME = savedHome;
        restoreHome(dir);
      }
    });

    test("a token-carried account uuid wins over the stored local uuid and no mint is persisted", async () => {
      setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
      const persistSpy = vi.spyOn(claudeCodeIntegration, "persistIdentityAccountUuid").mockImplementation(() => {});
      setClaudeIdentityForTest({ deviceId: "device-token-b54", accountUuid: "account-local-b54" });

      const result = await driveLogin({ onAuth: () => {} }, { tokenAccountUuid: "account-token-b54" }) as {
        accountId?: string;
        accountUuid?: string;
        deviceId?: string;
      };

      expect(result.accountUuid).toBe("account-token-b54");
      expect(result.accountId).toBe("account-token-b54");
      expect(result.deviceId).toBe("device-token-b54");
      expect(persistSpy).not.toHaveBeenCalled();
    });

    test("a local identity accountUuid still lands when the token response omits account.uuid", async () => {
      setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
      setClaudeIdentityForTest({ deviceId: "device-local-b54", accountUuid: "account-local-b54" });

      const result = await driveLogin({ onAuth: () => {} }) as {
        accountId?: string;
        accountUuid?: string;
        deviceId?: string;
      };

      expect(result.accountUuid).toBe("account-local-b54");
      expect(result.accountId).toBe("account-local-b54");
      expect(result.deviceId).toBe("device-local-b54");
    });
  });

  describe("B-W7-55 (plugin surface): unreadable identity candidates surface at error level on init", () => {
    test("plugin init logs the unreadable identity candidates and still proceeds", async () => {
      const env = await setupTestEnv();
      cleanupEnv = env.cleanup;
      const client = createMockClient();

      vi.spyOn(claudeCodeIntegration, "loadIdentityWithFailures").mockReturnValue({
        identity: { deviceId: "", accountUuid: "" },
        readFailures: [
          { path: "/mock-home/.claude.json", cause: "EACCES: permission denied, open '/mock-home/.claude.json'" },
        ],
      });

      await ClaudeMultiAuthPlugin({ client } as never);

      await vi.waitFor(() => {
        const loud = client.logs.find(
          (entry) => entry.level === "error"
            && entry.message.includes("/mock-home/.claude.json"),
        );
        expect(loud).toBeDefined();
        expect(loud?.message).toContain("heartbeat");
      });
    });

    test("readable identity candidates produce no identity failure log", async () => {
      const env = await setupTestEnv();
      cleanupEnv = env.cleanup;
      const client = createMockClient();

      vi.spyOn(claudeCodeIntegration, "loadIdentityWithFailures").mockReturnValue({
        identity: { deviceId: "device-clean-b55", accountUuid: "account-clean-b55" },
        readFailures: [],
      });

      await ClaudeMultiAuthPlugin({ client } as never);
      for (let i = 0; i < 5; i += 1) {
        await Promise.resolve();
      }

      expect(client.logs.filter((entry) => entry.message.includes("identity"))).toEqual([]);
    });
  });

  describe("B-W7-57: a failed live fingerprint refresh surfaces at error level naming the stale template", () => {
    test("a rejected refresh logs an error naming that the stale bundled template remains in force", async () => {
      const env = await setupTestEnv();
      cleanupEnv = env.cleanup;
      const client = createMockClient();

      vi.spyOn(claudeCodeIntegration, "refreshLiveFingerprint").mockRejectedValue(
        new Error("capture probe exploded canary"),
      );

      await ClaudeMultiAuthPlugin({ client } as never);

      await vi.waitFor(() => {
        const loud = client.logs.find(
          (entry) => entry.level === "error"
            && entry.message.includes("live fingerprint refresh failed"),
        );
        expect(loud).toBeDefined();
        expect(loud?.message).toContain("stale bundled fingerprint template remains in force");
      });
    });

    test("a successful refresh that does not drift logs no fingerprint failure", async () => {
      const env = await setupTestEnv();
      cleanupEnv = env.cleanup;
      const client = createMockClient();

      vi.spyOn(claudeCodeIntegration, "refreshLiveFingerprint").mockResolvedValue(undefined);

      await ClaudeMultiAuthPlugin({ client } as never);
      for (let i = 0; i < 5; i += 1) {
        await Promise.resolve();
      }

      expect(client.logs.filter((entry) => entry.message.includes("fingerprint refresh failed"))).toEqual([]);
    });
  });
});
