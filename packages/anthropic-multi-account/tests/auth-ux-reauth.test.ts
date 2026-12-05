import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ReauthIdentityMissingError, wrapCallbackWithAccountReplace, type OAuthFlowResult } from "../src/auth-ux/handler";
import type { AccountManager } from "../src/accounts/manager";
import type { ManagedAccount, OAuthCredentials } from "../src/shared/types";

const NEW_CREDENTIALS: OAuthCredentials = {
  type: "oauth",
  refresh: "refresh-new",
  access: "access-new",
  expires: Date.now() + 3600_000,
};

function makeSuccessFlow(): OAuthFlowResult {
  return {
    url: "https://claude.ai/oauth/authorize",
    instructions: "Complete authorization in your browser.",
    method: "auto",
    callback: async () => ({
      type: "success",
      refresh: NEW_CREDENTIALS.refresh,
      access: NEW_CREDENTIALS.access,
      expires: NEW_CREDENTIALS.expires,
    }),
  };
}

function makeAccount(overrides: Partial<ManagedAccount>): ManagedAccount {
  return {
    index: 0,
    refreshToken: "refresh-old",
    addedAt: 0,
    lastUsed: 0,
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    ...overrides,
  };
}

function makeManager(replaceAccountCredentials: AccountManager["replaceAccountCredentials"]): AccountManager {
  return { replaceAccountCredentials } as unknown as AccountManager;
}

describe("re-auth credential replacement (B-W7-150)", () => {
  let consoleLogSpy: MockInstance<typeof console.log>;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails typed and never claims success when the account record has no uuid", async () => {
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const replaceAccountCredentials = vi.fn().mockResolvedValue(undefined);
    const account = makeAccount({ email: "legacy@example.com" });

    const wrapped = wrapCallbackWithAccountReplace(makeSuccessFlow(), makeManager(replaceAccountCredentials), account);
    const error: unknown = await wrapped.callback().then(
      () => null,
      (rejected: unknown) => rejected,
    );

    const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
    expect(loggedMessages.some((msg) => msg.includes("re-authenticated successfully"))).toBe(false);

    expect(error).toBeInstanceOf(ReauthIdentityMissingError);
    if (!(error instanceof ReauthIdentityMissingError)) {
      throw new Error("Expected ReauthIdentityMissingError");
    }
    expect(error.message).toContain("legacy@example.com");
    expect(error.message).toContain("uuid");
    expect(replaceAccountCredentials).not.toHaveBeenCalled();
  });

  it("replaces the credentials and only then reports success when the account has a uuid", async () => {
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const replaceAccountCredentials = vi.fn().mockResolvedValue(undefined);
    const account = makeAccount({ uuid: "uuid-1", email: "known@example.com" });
    const flow = makeSuccessFlow();
    flow._account = { accountId: "acc-1", email: "known@example.com" };

    const wrapped = wrapCallbackWithAccountReplace(flow, makeManager(replaceAccountCredentials), account);
    const result = await wrapped.callback();

    expect(result.type).toBe("success");
    expect(replaceAccountCredentials).toHaveBeenCalledTimes(1);
    expect(replaceAccountCredentials).toHaveBeenCalledWith(
      "uuid-1",
      expect.objectContaining({ refresh: "refresh-new", access: "access-new" }),
      expect.objectContaining({ accountId: "acc-1" }),
    );

    const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
    expect(loggedMessages.some((msg) => msg.includes("known@example.com re-authenticated successfully"))).toBe(true);
  });

  it("propagates the replacement failure and never claims success when the credential write rejects", async () => {
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const replaceAccountCredentials = vi.fn().mockRejectedValue(new Error("disk on fire"));
    const account = makeAccount({ uuid: "uuid-1", email: "known@example.com" });

    const wrapped = wrapCallbackWithAccountReplace(makeSuccessFlow(), makeManager(replaceAccountCredentials), account);
    const error: unknown = await wrapped.callback().then(
      () => null,
      (rejected: unknown) => rejected,
    );

    expect((error as Error | null)?.message).toContain("disk on fire");

    const loggedMessages = consoleLogSpy.mock.calls.map((args) => String(args[0]));
    expect(loggedMessages.some((msg) => msg.includes("re-authenticated successfully"))).toBe(false);
  });
});
