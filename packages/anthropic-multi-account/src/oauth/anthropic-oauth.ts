import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { TOKEN_REFRESH_TIMEOUT_MS } from "../shared/constants";
import { claudeCodeIntegration } from "../claude-code";
import { startCallbackServer } from "./callback-server";
import { generatePKCE, generateState } from "./pkce";
import { runNodeTokenRequest } from "./token-node-request";
import { fetchProfile, fetchUsage } from "../usage";
import { getJsonErrorPosition } from "../shared/error-utils";
import {
  TokenResponseSchema,
  type CredentialRefreshPatch,
  type StoredAccount,
  type TokenResponse,
} from "../shared/types";

const TOKEN_REQUEST_EXECUTABLE = process.env.OPENCODE_REFRESH_NODE_EXECUTABLE || "node";

type BrowserExec = (command: string, callback?: (error: Error | null) => void) => void;

let browserExec: BrowserExec = (command, callback) => {
  exec(command, callback);
};

let callbackServerStarter: typeof startCallbackServer = startCallbackServer;
let profileFetcher: typeof fetchProfile = fetchProfile;
let usageFetcher: typeof fetchUsage = fetchUsage;

interface NodeTokenEnvelope {
  ok?: boolean;
  status?: number;
  body?: string;
  error?: string;
}

export interface LoginCallbacks {
  onAuth(info: { url: string; instructions?: string }): void;
  onProgress?(msg: string): void;
}

/** B-W7-54: the OAuth login could not establish a stable account identity.
 * The silent random-uuid fallback churned the account identity on every
 * re-login, so stored accounts lost continuity; the login now fails typed
 * naming both checked sources and the remediation instead of fabricating. */
export class AccountIdentityUnavailableError extends Error {
  readonly tokenAccountUuidPresent: boolean;
  readonly localIdentityAccountUuidPresent: boolean;

  constructor(options: {
    tokenAccountUuidPresent: boolean;
    localIdentityAccountUuidPresent: boolean;
  }) {
    super(
      "The OAuth login could NOT establish a stable account identity:"
      + " neither the token response nor the local Claude identity files carry an account uuid."
      + " A random uuid would churn the account identity on every re-login and break stored-account continuity,"
      + " so the login fails instead of fabricating one."
      + " Re-run the login so the OAuth endpoint returns account.uuid,"
      + " or restore the local Claude identity file (~/.claude.json) so an account uuid is readable.",
    );
    this.name = "AccountIdentityUnavailableError";
    this.tokenAccountUuidPresent = options.tokenAccountUuidPresent;
    this.localIdentityAccountUuidPresent = options.localIdentityAccountUuidPresent;
    Object.setPrototypeOf(this, AccountIdentityUnavailableError.prototype);
  }
}

export type LoginResult = Partial<StoredAccount>;

export class TokenExchangeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TokenExchangeError";
  }
}

export class TokenRefreshError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TokenRefreshError";
  }
}

function buildTokenRequestError(url: string, details: string): Error {
  return new Error(`Anthropic token request failed. url=${url}; details=${details}`);
}

function buildTokenInvalidJsonError(url: string, position: string): Error {
  // The raw parse error and the response body are never interpolated: V8's
  // message embeds a window of the input verbatim, and the token endpoint's
  // body can carry credential material. The surface names the url, the
  // cause class, the parse position figure only, and the remediation.
  return new Error(
    `Anthropic token request returned invalid JSON. url=${url}; position=${position}; remediation=retry the token request (a persistently malformed response means the upstream auth endpoint is broken)`,
  );
}

function parseNodeTokenEnvelope(output: string, endpoint: string): NodeTokenEnvelope {
  try {
    return JSON.parse(output) as NodeTokenEnvelope;
  } catch (error) {
    throw buildTokenInvalidJsonError(endpoint, getJsonErrorPosition(error));
  }
}

function parseTokenResponseBody(body: string, endpoint: string): TokenResponse {
  let parsed: unknown;

  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw buildTokenInvalidJsonError(endpoint, getJsonErrorPosition(error));
  }

  return v.parse(TokenResponseSchema, parsed);
}

function getOpenBrowserCommand(url: string, platform = process.platform): string {
  if (platform === "win32") {
    return `rundll32.exe url.dll,FileProtocolHandler ${JSON.stringify(url)}`;
  }

  if (platform === "darwin") {
    return `open ${JSON.stringify(url)}`;
  }

  return `xdg-open ${JSON.stringify(url)}`;
}

function openBrowser(url: string): void {
  try {
    browserExec(getOpenBrowserCommand(url), () => {});
  } catch {
    // best-effort
  }
}

function resolveStoredClaudeIdentity(tokens: TokenResponse): Pick<StoredAccount, "accountId" | "accountUuid" | "deviceId"> {
  const localIdentity = claudeCodeIntegration.loadIdentity();
  const tokenAccountUuid = tokens.account?.uuid;
  const localAccountUuid = localIdentity.accountUuid;

  if (!tokenAccountUuid && !localAccountUuid) {
    // Fail loud (B-W7-54): the missing identity used to be replaced by a
    // random uuid silently, so identity continuity broke on every re-login
    // (each login minted a fresh identity no stored account could match).
    // The login fails typed instead of fabricating an identity; the deviceId
    // mint below stays legitimate bootstrap behaviour.
    throw new AccountIdentityUnavailableError({
      tokenAccountUuidPresent: Boolean(tokenAccountUuid),
      localIdentityAccountUuidPresent: Boolean(localAccountUuid),
    });
  }

  const accountUuid = tokenAccountUuid || localAccountUuid;
  const deviceId = localIdentity.deviceId || randomUUID();

  return {
    accountId: accountUuid,
    accountUuid,
    deviceId,
  };
}

function buildAuthorizeUrl(params: {
  authorizeUrl: string;
  clientId: string;
  scopes: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}): string {
  const url = new URL(params.authorizeUrl);
  url.searchParams.set("code", "true");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  return url.toString();
}

async function postTokenEndpoint(
  contentType: string,
  body: string,
  timeoutMs = TOKEN_REFRESH_TIMEOUT_MS,
  userAgent?: string,
): Promise<TokenResponse> {
  const derivedProfile = await claudeCodeIntegration.loadAuthProfile();
  const oauthConfig = derivedProfile.oauthConfig;
  const endpoint = oauthConfig.tokenUrl;
  const resolvedUserAgent = userAgent ?? derivedProfile.userAgent;

  let output: string;
  try {
    output = await runNodeTokenRequest({
      body,
      contentType,
      endpoint,
      executable: TOKEN_REQUEST_EXECUTABLE,
      timeoutMs,
      userAgent: resolvedUserAgent,
    });
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    throw buildTokenRequestError(endpoint, details);
  }

  const result = parseNodeTokenEnvelope(output, endpoint);
  if (result.ok) {
    return parseTokenResponseBody(result.body ?? "", endpoint);
  }

  if (result.error) {
    throw buildTokenRequestError(endpoint, result.error);
  }

  throw buildTokenRequestError(
    endpoint,
    `Error: HTTP request failed. status=${result.status ?? 0}; url=${endpoint}; body=${result.body ?? ""}`,
  );
}

const CODE_EXCHANGE_TIMEOUT_MS = 30_000;

async function exchangeCodeForTokens(params: {
  code: string;
  codeVerifier: string;
  state: string;
  redirectUri: string;
}): Promise<TokenResponse> {
  const derivedProfile = await claudeCodeIntegration.loadAuthProfile();
  const oauthConfig = derivedProfile.oauthConfig;

  const body = JSON.stringify({
    grant_type: "authorization_code",
    client_id: oauthConfig.clientId,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
    state: params.state,
  });

  return postTokenEndpoint("application/json", body, CODE_EXCHANGE_TIMEOUT_MS);
}

export async function loginWithOAuth(callbacks: LoginCallbacks): Promise<Partial<StoredAccount>> {
  const { oauthConfig: cfg } = await claudeCodeIntegration.loadAuthProfile();
  const { verifier: codeVerifier, challenge: codeChallenge } = generatePKCE();
  const state = generateState();
  const { port, waitForCode, stop } = await callbackServerStarter({ expectedState: state });
  const redirectUri = `http://localhost:${port}/callback`;

  try {
    const authorizeUrl = buildAuthorizeUrl({
      authorizeUrl: cfg.authorizeUrl,
      clientId: cfg.clientId,
      scopes: cfg.scopes,
      redirectUri,
      codeChallenge,
      state,
    });

    callbacks.onAuth({
      url: authorizeUrl,
      instructions: "Complete authorization in your browser.",
    });

    openBrowser(authorizeUrl);
    callbacks.onProgress?.("Waiting for browser authorization...");

    const { code } = await waitForCode;

    callbacks.onProgress?.("Exchanging authorization code...");
    const tokens = await exchangeCodeForTokens({
      code,
      codeVerifier,
      state,
      redirectUri,
    });

    callbacks.onProgress?.("Fetching profile...");
    const profileResult = await profileFetcher(tokens.access_token);
    try {
      await usageFetcher(tokens.access_token);
    } catch {
      // best-effort
    }
    const profileData = profileResult.ok ? profileResult.data : undefined;
    const now = Date.now();

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: now + tokens.expires_in * 1000,
      email: profileData?.email ?? tokens.account?.email_address,
      planTier: profileData?.planTier ?? "",
      addedAt: now,
      lastUsed: now,
      ...resolveStoredClaudeIdentity(tokens),
    };
  } catch (error) {
    stop();
    throw error;
  }
}

const REFRESH_TIMEOUT_MS = 15_000;

export async function refreshWithOAuth(currentRefreshToken: string): Promise<CredentialRefreshPatch> {
  const { oauthConfig } = await claudeCodeIntegration.loadAuthProfile();

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: currentRefreshToken,
    client_id: oauthConfig.clientId,
  }).toString();

  const response = await postTokenEndpoint(
    "application/x-www-form-urlencoded",
    body,
    REFRESH_TIMEOUT_MS,
  );

  const patch: CredentialRefreshPatch = {
    accessToken: response.access_token,
    expiresAt: Date.now() + response.expires_in * 1000,
  };

  if (response.refresh_token) {
    patch.refreshToken = response.refresh_token;
  }

  if (response.account?.uuid) {
    patch.accountId = response.account.uuid;
    patch.accountUuid = response.account.uuid;
  }

  if (response.account?.email_address) {
    patch.email = response.account.email_address;
  }

  return patch;
}

export const detectOAuthConfig = claudeCodeIntegration.detectOAuthConfig;

export const anthropicOAuthTestExports = {
  getOpenBrowserCommand,
  postTokenEndpoint,
  exchangeCodeForTokens,
  loginWithOAuth,
  openBrowser,
  setCallbackServerStarterForTest(next: typeof startCallbackServer | null): void {
    callbackServerStarter = next ?? startCallbackServer;
  },
  setProfileFetcherForTest(next: typeof fetchProfile | null): void {
    profileFetcher = next ?? fetchProfile;
  },
  setUsageFetcherForTest(next: typeof fetchUsage | null): void {
    usageFetcher = next ?? fetchUsage;
  },
  setBrowserExecForTest(next: BrowserExec | null): void {
    browserExec = next ?? ((command, callback) => {
      exec(command, callback);
    });
  },
};
