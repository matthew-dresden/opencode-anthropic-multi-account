import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { createMockClient, readStorageFile, readStorageFileOrEmpty, setupTestEnv } from "../helpers";
import { AccountStore } from "../../src/accounts/store";
import { TokenExchangeError, TokenRefreshError } from "../../src/oauth/anthropic-oauth";
import type { CredentialOAuth, IntegrationOAuthAuthorization } from "../../src/v241/types";

// Authorize/refresh adapt the fork's existing PKCE + exchange + pool machinery to the
// opencode v2.4.1 integration OAuth contract (opencode-plugin/plugin/src/promise/integration.ts):
// `authorize` returns `{ url, instructions, mode: "code", callback }` and `callback(code)`
// returns a `Credential.OAuth { type, methodID, access, refresh, expires }` (epoch-ms
// `expires`, required `methodID`; @opencode/schema/credential v2.4.1), while recording
// the exchanged account into the pool store.

// ISOLATION: every test in this file can invoke the authorize/refresh callbacks, and the
// callbacks write the pool store when a refresh token is present. Without
// OPENCODE_CONFIG_DIR, AccountStore falls back to the machine's real
// ~/.config/opencode (multi-account-core config.ts), so a fresh temp dir is installed
// for EVERY test below and restored afterwards.
let testEnv: Awaited<ReturnType<typeof setupTestEnv>> | null = null;
let testDir: string;

beforeEach(async () => {
  testEnv = await setupTestEnv();
  testDir = testEnv.dir;
  // Guard: store touchpoints must resolve under the sandbox dir, never the real config dir.
  expect(process.env.OPENCODE_CONFIG_DIR).toBe(testDir);
});

afterEach(async () => {
  await testEnv?.cleanup();
  testEnv = null;
});

const FIXTURE_OAUTH_CONFIG = {
  clientId: "fixture-client-id",
  authorizeUrl: "https://fixture.example/authorize",
  tokenUrl: "https://fixture.example/token",
  scopes: "fixture:scope",
  baseApiUrl: "https://fixture.example",
  source: "fallback" as const,
};

function createFakeExchange() {
  const calls: Array<{ code: string; codeVerifier: string; state: string; redirectUri: string }> = [];
  const exchange = async (params: {
    code: string;
    codeVerifier: string;
    state: string;
    redirectUri: string;
  }) => {
    calls.push(params);
    return {
      access_token: "fixture-access-token",
      refresh_token: "fixture-refresh-token",
      expires_in: 3600,
      account: { uuid: "fixture-account-uuid", email_address: "fixture@example.com" },
    };
  };
  return { calls, exchange };
}

type CodeAuthorization = Extract<IntegrationOAuthAuthorization, { mode: "code" }>;

/** Runtime guard: narrows the authorization union to the code-mode variant or fails the test. */
function expectCodeMode(authorization: IntegrationOAuthAuthorization): CodeAuthorization {
  if (authorization.mode !== "code") {
    throw new Error(`expected a code-mode authorization, got mode "${authorization.mode}"`);
  }
  return authorization;
}

/** The console paste format: the authorization code plus the state the authorize URL carried. */
function pasteFor(authorization: IntegrationOAuthAuthorization, code: string): string {
  const state = new URL(authorization.url).searchParams.get("state")!;
  return `${code}#${state}`;
}

describe("v241 authorize", () => {
  test("returns the v2.4.1 code-mode authorization shape with a PKCE authorize URL", async () => {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const fake = createFakeExchange();

    const authorize = createAuthorize({
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      exchangeCode: fake.exchange,
      client: createMockClient(),
    });

    const authorization = await authorize();

    expect(authorization.mode).toBe("code");
    expect(typeof authorization.instructions).toBe("string");
    expect(authorization.instructions.length).toBeGreaterThan(0);
    expect(typeof authorization.callback).toBe("function");

    const url = new URL(authorization.url);
    expect(url.origin + url.pathname).toBe(FIXTURE_OAUTH_CONFIG.authorizeUrl);
    expect(url.searchParams.get("client_id")).toBe(FIXTURE_OAUTH_CONFIG.clientId);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe(FIXTURE_OAUTH_CONFIG.scopes);
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBeTruthy();
  });

  test("callback exchanges the code and maps the token payload to Credential.OAuth (epoch-ms expires, methodID)", async () => {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const fake = createFakeExchange();

    const authorize = createAuthorize({
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      exchangeCode: fake.exchange,
      client: createMockClient(),
    });

    const authorization = expectCodeMode(await authorize());
    // Guard: the callback writes the pool store; it must stay in the sandbox dir.
    expect(process.env.OPENCODE_CONFIG_DIR).toBe(testDir);
    const before = Date.now();
    const credential = await authorization.callback(pasteFor(authorization, "fixture-code"));
    const after = Date.now();

    expect(credential.type).toBe("oauth");
    expect(credential.methodID).toBe("claude-multi-auth");
    expect(credential.access).toBe("fixture-access-token");
    expect(credential.refresh).toBe("fixture-refresh-token");
    // expires_in is seconds; the fork stores epoch ms (now + expires_in * 1000).
    expect(credential.expires).toBeGreaterThanOrEqual(before + 3600 * 1000 - 1500);
    expect(credential.expires).toBeLessThanOrEqual(after + 3600 * 1000 + 1500);

    expect(fake.calls).toHaveLength(1);
    const exchangeCall = fake.calls[0]!;
    expect(exchangeCall.code).toBe("fixture-code");
    expect(exchangeCall.codeVerifier).toBeTruthy();
    expect(exchangeCall.redirectUri).toBe("https://console.anthropic.com/oauth/code/callback");
    const authorizeUrl = new URL(authorization.url);
    expect(exchangeCall.state).toBe(authorizeUrl.searchParams.get("state"));
  });

  test("callback records the exchanged account into the pool store as the active account", async () => {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const fake = createFakeExchange();

    const authorize = createAuthorize({
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      exchangeCode: fake.exchange,
      client: createMockClient(),
    });

    const authorization = expectCodeMode(await authorize());
    const credential = await authorization.callback(pasteFor(authorization, "fixture-code"));

    // Reading the store under the sandbox dir and finding the account proves the
    // resolved store path stayed under OPENCODE_CONFIG_DIR for this callback.
    const storage = await readStorageFile(testDir);
    expect(storage.accounts).toHaveLength(1);
    const stored = storage.accounts[0]!;
    expect(stored.accessToken).toBe(credential.access);
    expect(stored.refreshToken).toBe(credential.refresh);
    expect(stored.expiresAt).toBe(credential.expires);
    expect(stored.email).toBe("fixture@example.com");
    expect(storage.activeAccountUuid).toBe(stored.uuid);
  });

  test("callback accepts the console paste format code#state and rejects a mismatched state", async () => {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const fake = createFakeExchange();

    const authorize = createAuthorize({
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      exchangeCode: fake.exchange,
      client: createMockClient(),
    });

    const authorization = expectCodeMode(await authorize());
    const state = new URL(authorization.url).searchParams.get("state")!;

    const credential = await authorization.callback(`fixture-code#${state}`);
    expect(credential.access).toBe("fixture-access-token");
    expect(credential.methodID).toBe("claude-multi-auth");
    expect(fake.calls[0]!.code).toBe("fixture-code");

    await expect(authorization.callback("fixture-code#tampered-state")).rejects.toThrow(/state/i);
    expect(fake.calls).toHaveLength(1); // rejected paste never reached the exchange
  });
});

describe("v241 authorize - pasted code must be code#state with the expected state (strict)", () => {
  async function startAuthorization() {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const fake = createFakeExchange();
    const authorize = createAuthorize({
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      exchangeCode: fake.exchange,
      client: createMockClient(),
    });
    const authorization = expectCodeMode(await authorize());
    const state = new URL(authorization.url).searchParams.get("state")!;
    return { authorization, fake, state };
  }

  test.each([
    ["no # separator", () => "fixture-code"],
    ["an empty state after #", () => "fixture-code#"],
    ["a wrong state", () => "fixture-code#some-other-state"],
    ["an empty code before #", (state: string) => `#${state}`],
    ["whitespace only", () => "   "],
  ])("rejects a paste with %s with a TokenExchangeError and never reaches the exchange", async (_label, paste) => {
    const { authorization, fake, state } = await startAuthorization();

    const failure = await authorization.callback(paste(state)).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(TokenExchangeError);
    const message = (failure as Error).message;
    expect(message).toMatch(/code#state/);
    expect(message).toMatch(/Remediation:/);
    // The expected state is a login-attempt secret: never echoed in the error text.
    expect(message).not.toContain(state);
    expect(fake.calls).toHaveLength(0);
    expect((await readStorageFileOrEmpty(testDir)).accounts).toHaveLength(0);
  });

  test("accepts the correct code#state paste (surrounding whitespace trimmed)", async () => {
    const { authorization, fake, state } = await startAuthorization();
    const credential = await authorization.callback(`  fixture-code#${state}\n`);
    expect(credential.access).toBe("fixture-access-token");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.code).toBe("fixture-code");
    expect(fake.calls[0]!.state).toBe(state);
  });
});

describe("v241 authorize - token exchange rejection", () => {
  test("a rejecting exchange surfaces from the callback and leaves the pool untouched", async () => {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const exchangeFailure = new TokenExchangeError("exchange refused: invalid_grant");
    const authorize = createAuthorize({
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      exchangeCode: async () => {
        throw exchangeFailure;
      },
      client: createMockClient(),
    });
    const authorization = expectCodeMode(await authorize());

    await expect(authorization.callback(pasteFor(authorization, "fixture-code"))).rejects.toBe(exchangeFailure);

    expect((await readStorageFileOrEmpty(testDir)).accounts).toHaveLength(0);
  });
});

describe("v241 authorize - AddAccountResult outcomes are explicit (never ignored)", () => {
  async function authorizeWith(
    exchange: ReturnType<typeof createFakeExchange>["exchange"],
    client: ReturnType<typeof createMockClient>,
  ) {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const authorize = createAuthorize({ loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG, exchangeCode: exchange, client });
    return expectCodeMode(await authorize());
  }

  test("a new account is added without an outcome warning", async () => {
    const client = createMockClient();
    const authorization = await authorizeWith(createFakeExchange().exchange, client);
    await authorization.callback(pasteFor(authorization, "c"));
    expect(client.logs).toHaveLength(0);
    expect((await readStorageFile(testDir)).accounts).toHaveLength(1);
  });

  test("duplicate-refresh-token: warns that the pool is unchanged and returns the credential", async () => {
    const client = createMockClient();
    const exchange = createFakeExchange().exchange;
    const first = await authorizeWith(exchange, client);
    await first.callback(pasteFor(first, "c1"));
    const second = await authorizeWith(exchange, client);
    const credential = await second.callback(pasteFor(second, "c2"));

    expect(credential.refresh).toBe("fixture-refresh-token");
    expect((await readStorageFile(testDir)).accounts).toHaveLength(1);
    const outcome = client.logs.find((entry) => entry.extra?.reason === "duplicate-refresh-token");
    expect(outcome?.level).toBe("warn");
    expect(outcome?.message).toMatch(/already in the pool/);
  });

  test("credentials-replaced: logs that the same-email account was re-authenticated", async () => {
    const client = createMockClient();
    const first = await authorizeWith(createFakeExchange().exchange, client);
    await first.callback(pasteFor(first, "c1"));
    const rotatedExchange = async () => ({
      access_token: "rotated-access-token",
      refresh_token: "rotated-refresh-token",
      expires_in: 3600,
      account: { uuid: "fixture-account-uuid", email_address: "fixture@example.com" },
    });
    const second = await authorizeWith(rotatedExchange, client);
    await second.callback(pasteFor(second, "c2"));

    const storage = await readStorageFile(testDir);
    expect(storage.accounts).toHaveLength(1);
    expect(storage.accounts[0]!.refreshToken).toBe("rotated-refresh-token");
    const outcome = client.logs.find((entry) => entry.extra?.reason === "credentials-replaced");
    expect(outcome?.level).toBe("info");
    expect(outcome?.message).toMatch(/re-authenticated/);
  });

  test("store-duplicate: warns that a concurrent add left the pool unchanged", async () => {
    const client = createMockClient();
    const authorization = await authorizeWith(createFakeExchange().exchange, client);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const insert = vi.spyOn(AccountStore.prototype, "addAccount").mockResolvedValue(false);
    try {
      await authorization.callback(pasteFor(authorization, "c"));
    } finally {
      insert.mockRestore();
      consoleError.mockRestore();
    }
    const outcome = client.logs.find((entry) => entry.extra?.reason === "store-duplicate");
    expect(outcome?.level).toBe("warn");
    expect(outcome?.message).toMatch(/concurrently/);
  });
});

describe("v241 refresh", () => {
  function createFakeRefresh() {
    const calls: Array<{ refreshToken: string; accountId: string }> = [];
    const refreshTokenFn = async (refreshTokenValue: string, accountId: string) => {
      calls.push({ refreshToken: refreshTokenValue, accountId });
      return {
        ok: true as const,
        patch: {
          accessToken: "new-access-token",
          expiresAt: Date.now() + 7200 * 1000,
          refreshToken: "new-refresh-token",
        },
      };
    };
    return { calls, refreshTokenFn };
  }

  async function seedPoolStore() {
    const store = new AccountStore();
    await store.addAccount({
      uuid: "uuid-1",
      email: "owner@example.com",
      planTier: "",
      refreshToken: "fixture-refresh-token",
      accessToken: "old-access-token",
      expiresAt: 1,
      addedAt: 1,
      lastUsed: 1,
      enabled: true,
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    });
    await store.setActiveUuid("uuid-1");
    return store;
  }

  test("refresh maps the fork refresh patch to a new Credential.OAuth", async () => {
    await seedPoolStore();
    const { createRefresh } = await import("../../src/v241/authorize");
    const fake = createFakeRefresh();

    const refresh = createRefresh({ refreshTokenFn: fake.refreshTokenFn, client: createMockClient() });
    const credential: CredentialOAuth = {
      type: "oauth",
      methodID: "claude-multi-auth",
      access: "old-access-token",
      refresh: "fixture-refresh-token",
      expires: 1,
    };

    const next = await refresh(credential);

    expect(next.type).toBe("oauth");
    expect(next.methodID).toBe("claude-multi-auth");
    expect(next.access).toBe("new-access-token");
    expect(next.refresh).toBe("new-refresh-token");
    expect(next.expires).toBeGreaterThan(Date.now());
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.refreshToken).toBe("fixture-refresh-token");
    expect(fake.calls[0]!.accountId).toBe("uuid-1");
  });

  test("refresh updates the matching pool store entry", async () => {
    await seedPoolStore();
    const { createRefresh } = await import("../../src/v241/authorize");
    const fake = createFakeRefresh();

    const refresh = createRefresh({ refreshTokenFn: fake.refreshTokenFn, client: createMockClient() });
    await refresh({
      type: "oauth",
      methodID: "claude-multi-auth",
      access: "old-access-token",
      refresh: "fixture-refresh-token",
      expires: 1,
    });

    const storage = await readStorageFile(testDir);
    expect(storage.accounts).toHaveLength(1);
    expect(storage.accounts[0]!.accessToken).toBe("new-access-token");
    expect(storage.accounts[0]!.refreshToken).toBe("new-refresh-token");
  });

  test("refresh of a credential missing from the pool fails typed BEFORE rotating, naming the remediation and never the token", async () => {
    const { createRefresh } = await import("../../src/v241/authorize");
    const fake = createFakeRefresh();

    const refresh = createRefresh({ refreshTokenFn: fake.refreshTokenFn, client: createMockClient() });
    const failure = await refresh({
      type: "oauth",
      methodID: "claude-multi-auth",
      access: "orphan-access",
      refresh: "orphan-refresh-token",
      expires: 1,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(TokenRefreshError);
    const message = (failure as Error).message;
    expect(message).toMatch(/not in the account pool/);
    expect(message).toMatch(/Remediation:/);
    expect(message).not.toContain("orphan-refresh-token");
    // The server-side refresh token is never consumed for a credential the pool cannot track.
    expect(fake.calls).toHaveLength(0);
    expect((await readStorageFileOrEmpty(testDir)).accounts).toHaveLength(0);
  });
});

describe("v241 refresh - store write-back edge cases", () => {
  const POOLED_ACCOUNT = {
    uuid: "uuid-1", email: "owner@example.com", planTier: "", refreshToken: "fixture-refresh-token",
    accessToken: "old-access-token", expiresAt: 1, addedAt: 1, lastUsed: 1, enabled: true,
    consecutiveAuthFailures: 0, isAuthDisabled: false,
  };
  const CREDENTIAL: CredentialOAuth = {
    type: "oauth", methodID: "claude-multi-auth", access: "old-access-token", refresh: "fixture-refresh-token", expires: 1,
  };

  test("a pool entry that disappears while the refresh is in flight fails typed with the remediation", async () => {
    const store = new AccountStore();
    await store.addAccount(POOLED_ACCOUNT);
    const { createRefresh } = await import("../../src/v241/authorize");
    const refresh = createRefresh({
      // The refresh round trip is when a concurrent process can remove the account:
      // the entry is gone by the time the rotated tokens are written back.
      refreshTokenFn: async () => {
        await store.removeAccount("uuid-1");
        return { ok: true as const, patch: { accessToken: "new-access-token", expiresAt: Date.now() + 7_200_000, refreshToken: "new-refresh-token" } };
      },
      client: createMockClient(),
    });

    const failure = await refresh(CREDENTIAL).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(TokenRefreshError);
    const message = (failure as Error).message;
    expect(message).toMatch(/pool entry disappeared while the refresh was in flight/);
    expect(message).toMatch(/Remediation:/);
    expect(message).not.toContain("new-refresh-token");
    expect((await readStorageFile(testDir)).accounts).toHaveLength(0);
  });

  test("a refresh patch without a refreshToken keeps the stored and returned refresh token and updates the access token", async () => {
    await new AccountStore().addAccount(POOLED_ACCOUNT);
    const { createRefresh } = await import("../../src/v241/authorize");
    const expiresAt = Date.now() + 7_200_000;
    const refresh = createRefresh({
      refreshTokenFn: async () => ({ ok: true as const, patch: { accessToken: "new-access-token", expiresAt } }),
      client: createMockClient(),
    });

    const next = await refresh(CREDENTIAL);

    expect(next).toEqual({
      type: "oauth",
      methodID: "claude-multi-auth",
      access: "new-access-token",
      refresh: "fixture-refresh-token",
      expires: expiresAt,
    });
    const stored = (await readStorageFile(testDir)).accounts[0]!;
    expect(stored.accessToken).toBe("new-access-token");
    expect(stored.refreshToken).toBe("fixture-refresh-token");
    expect(stored.expiresAt).toBe(expiresAt);
  });

  test("returns the pool's newer credential when the pool rotated while the refresh ran, instead of clobbering it with the loser's patch (AzDO 2940)", async () => {
    const store = new AccountStore();
    await store.addAccount(POOLED_ACCOUNT);
    const { createRefresh } = await import("../../src/v241/authorize");
    const refresh = createRefresh({
      refreshTokenFn: async () => {
        // A concurrent refresh wins the race while this call is on the wire:
        // the pool rotates to newer credentials before this call's patch lands.
        await store.mutateAccount("uuid-1", (account) => {
          account.accessToken = "concurrent-access-token";
          account.refreshToken = "concurrent-refresh-token";
          account.expiresAt = Date.now() + 9_000_000;
        });
        return {
          ok: true as const,
          patch: { accessToken: "loser-access-token", expiresAt: Date.now() + 7_200_000, refreshToken: "loser-refresh-token" },
        };
      },
      client: createMockClient(),
    });

    const next = await refresh(CREDENTIAL);

    // The loser's patch must not clobber the concurrent rotation: the host
    // receives the pool's newer credential, and the pool keeps it.
    expect(next.access).toBe("concurrent-access-token");
    expect(next.refresh).toBe("concurrent-refresh-token");
    const stored = (await readStorageFile(testDir)).accounts[0]!;
    expect(stored.accessToken).toBe("concurrent-access-token");
    expect(stored.refreshToken).toBe("concurrent-refresh-token");
  });

  test("a pool entry that disappears before the store's refresh lock admits the call fails typed without consuming a token (AzDO 2940)", async () => {
    const store = new AccountStore();
    await store.addAccount(POOLED_ACCOUNT);
    const { createRefresh } = await import("../../src/v241/authorize");
    let refreshCalls = 0;
    const refresh = createRefresh({
      refreshTokenFn: async () => {
        refreshCalls += 1;
        return { ok: true as const, patch: { accessToken: "new-access-token", expiresAt: Date.now() + 7_200_000, refreshToken: "new-refresh-token" } };
      },
      client: createMockClient(),
    });
    // The entry vanishes in the window between the pre-check snapshot and the
    // store's refresh lock: the pre-check still yields the credential snapshot,
    // but the lock's re-read finds the entry gone.
    const originalReadCredentials = AccountStore.prototype.readCredentials;
    const readCredentialsSpy = vi.spyOn(AccountStore.prototype, "readCredentials");
    readCredentialsSpy.mockImplementation(async function (this: unknown, uuid: string) {
      const credentials = await originalReadCredentials.call(this, uuid);
      await store.removeAccount(uuid);
      return credentials;
    });

    try {
      const failure = await refresh(CREDENTIAL).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(TokenRefreshError);
      const message = (failure as Error).message;
      expect(message).toMatch(/disappeared before the refresh ran/);
      expect(message).toMatch(/found the entry already gone/);
      expect(message).toMatch(/no refresh was attempted/);
      expect(message).toMatch(/Remediation:/);
      expect(refreshCalls).toBe(0);
      expect((await readStorageFile(testDir)).accounts).toHaveLength(0);
    } finally {
      readCredentialsSpy.mockRestore();
    }
  });

  test("a credential whose snapshot read finds the entry gone fails the pre-check typed without consuming a token (AzDO 2940)", async () => {
    const store = new AccountStore();
    await store.addAccount(POOLED_ACCOUNT);
    const { createRefresh } = await import("../../src/v241/authorize");
    let refreshCalls = 0;
    const refresh = createRefresh({
      refreshTokenFn: async () => {
        refreshCalls += 1;
        return { ok: true as const, patch: { accessToken: "new-access-token", expiresAt: Date.now() + 7_200_000, refreshToken: "new-refresh-token" } };
      },
      client: createMockClient(),
    });
    // The entry vanishes before the snapshot read: the pre-check itself finds
    // nothing, so the refresh is refused before any network call.
    const originalReadCredentials = AccountStore.prototype.readCredentials;
    const readCredentialsSpy = vi.spyOn(AccountStore.prototype, "readCredentials");
    readCredentialsSpy.mockImplementation(async function (this: unknown, uuid: string) {
      await store.removeAccount(uuid);
      return await originalReadCredentials.call(this, uuid);
    });

    try {
      const failure = await refresh(CREDENTIAL).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(TokenRefreshError);
      const message = (failure as Error).message;
      expect(message).toMatch(/the credential's refresh token is not in the account pool/);
      expect(message).toMatch(/no refresh was attempted and the stored refresh token was not consumed/);
      expect(message).toMatch(/Remediation:/);
      expect(refreshCalls).toBe(0);
      expect((await readStorageFile(testDir)).accounts).toHaveLength(0);
    } finally {
      readCredentialsSpy.mockRestore();
    }
  });
});

describe("v241 refresh - classified refusal surface (P2 #2870)", () => {
  test("refresh error names the permanence class; the classified detail rides the app log", async () => {
    const { createRefresh } = await import("../../src/v241/authorize");
    await new AccountStore().addAccount({
      uuid: "uuid-1", email: "owner@example.com", planTier: "", refreshToken: "r",
      accessToken: "a", expiresAt: 1, addedAt: 1, lastUsed: 1, enabled: true,
      consecutiveAuthFailures: 0, isAuthDisabled: false,
    });
    const refresh = createRefresh({
      // v1.0.5 contract: TokenRefreshResult failure branch carries only the
      // permanence class; the classified status + endpoint detail are logged
      // by the refresh routine itself (src/oauth/token.ts).
      refreshTokenFn: async () => ({
        ok: false,
        permanent: false,
      }),
      client: createMockClient(),
    });
    await expect(
      refresh({ type: "oauth", methodID: "claude-multi-auth", access: "a", refresh: "r", expires: Date.now() }),
    ).rejects.toThrow(/Token refresh failed \(class=transient\)/);
  });
});

describe("v241 refresh - transient and permanent failures are distinct typed outcomes", () => {
  test.each([
    [false, "transient"],
    [true, "permanent"],
  ])("permanent=%s rejects as a TokenRefreshError with class=%s", async (permanent, expectedClass) => {
    const store = new AccountStore();
    await store.addAccount({
      uuid: "uuid-1", email: "owner@example.com", planTier: "", refreshToken: "fixture-refresh-token",
      accessToken: "old-access-token", expiresAt: 1, addedAt: 1, lastUsed: 1, enabled: true,
      consecutiveAuthFailures: 0, isAuthDisabled: false,
    });
    const { createRefresh } = await import("../../src/v241/authorize");
    const refresh = createRefresh({
      refreshTokenFn: async () => ({ ok: false as const, permanent }),
      client: createMockClient(),
    });

    const failure = await refresh({
      type: "oauth", methodID: "claude-multi-auth", access: "a", refresh: "fixture-refresh-token", expires: 1,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(TokenRefreshError);
    expect((failure as Error).message).toContain(`class=${expectedClass}`);
    expect((failure as Error).message).toMatch(/Remediation:/);
    // The pool entry is untouched by a failed refresh.
    expect((await readStorageFile(testDir)).accounts[0]!.accessToken).toBe("old-access-token");
  });
});

describe("v241 authorize - pool expiry units convention pin (P2 #2870)", () => {
  test("pool store receives credential.expires verbatim in epoch ms (no re-multiplication)", async () => {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const exchangeCode = async () => ({
      access_token: "at-fixture",
      refresh_token: "rt-fixture",
      expires_in: 28_733,
      account: { uuid: "acct-1", email_address: "pin@example.com" },
    });
    const authorize = createAuthorize({
      exchangeCode,
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      client: createMockClient(),
    });
    const authorization = expectCodeMode(await authorize());
    const credential = await authorization.callback(pasteFor(authorization, "pin-code"));
    // convention source: credential.expires is epoch ms = now + expires_in(seconds) * 1000
    expect(credential.expires).toBeGreaterThan(Date.now() + 28_000_000);
    expect(credential.expires).toBeLessThan(Date.now() + 29_500_000);
    // verbatim storage: pool expiresAt must equal credential.expires exactly (no *1000 anywhere)
    const stored = await readStorageFile(testDir);
    expect(stored.accounts[0]?.expiresAt).toBe(credential.expires);
  });
});

describe("v241 refresh - accountId is never a credential value (MAJOR)", () => {
  test("a refresh failure logs the pool uuid as accountId, never the refresh token", async () => {
    const { createRefresh } = await import("../../src/v241/authorize");
    const anthropicOAuth = await import("../../src/oauth/anthropic-oauth");
    const { refreshToken } = await import("../../src/oauth/token");
    const REFRESH_TOKEN = "rt-live-fixture-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const client = createMockClient();
    await new AccountStore().addAccount({
      uuid: "uuid-pooled", email: "owner@example.com", planTier: "", refreshToken: REFRESH_TOKEN,
      accessToken: "old-access-token", expiresAt: 1, addedAt: 1, lastUsed: 1, enabled: true,
      consecutiveAuthFailures: 0, isAuthDisabled: false,
    });
    const spy = vi.spyOn(anthropicOAuth, "refreshWithOAuth").mockRejectedValue(
      new Error(
        `Anthropic token request failed. url=https://platform.claude.com/v1/oauth/token; details=Error: HTTP request failed. status=400; url=https://platform.claude.com/v1/oauth/token; body={"error":"invalid_grant"}`,
      ),
    );
    try {
      const refresh = createRefresh({
        refreshTokenFn: (rt, accountId, c) => refreshToken(rt, accountId, c),
        client,
      });
      const failure = await refresh({
        type: "oauth", methodID: "claude-multi-auth", access: "a", refresh: REFRESH_TOKEN, expires: Date.now(),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(TokenRefreshError);
      expect((failure as Error).message).toMatch(/Token refresh failed/);
      expect((failure as Error).message).not.toContain(REFRESH_TOKEN);
      expect(client.logs.length).toBe(1);
      const serialized = JSON.stringify(client.logs[0]);
      expect(serialized).not.toContain(REFRESH_TOKEN);
      expect(client.logs[0]?.extra).toMatchObject({ accountId: "uuid-pooled" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("v241 authorize - an exchange without a refresh_token fails typed", () => {
  test("the callback rejects, returns no credential, and leaves the pool untouched", async () => {
    const { createAuthorize } = await import("../../src/v241/authorize");
    const exchangeCode = async () => ({
      access_token: "at-fixture",
      // no refresh_token: the account could never be rotated or pooled
      expires_in: 3_600,
      account: { uuid: "acct-1", email_address: "norefresh@example.com" },
    });
    const authorize = createAuthorize({
      exchangeCode,
      loadOAuthConfig: async () => FIXTURE_OAUTH_CONFIG,
      client: createMockClient(),
    });
    const authorization = expectCodeMode(await authorize());

    const failure = await authorization.callback(pasteFor(authorization, "norefresh-code")).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(TokenExchangeError);
    const message = (failure as Error).message;
    expect(message).toContain("refresh_token");
    expect(message.toLowerCase()).toContain("pool");
    expect(message).toMatch(/Remediation:/);
    expect(message).not.toContain("at-fixture");
    expect((await readStorageFileOrEmpty(testDir)).accounts).toHaveLength(0);
  });
});
