import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { TOKEN_REFRESH_TIMEOUT_MS } from "../shared/constants";
import { claudeCodeIntegration } from "../claude-code";
import { startCallbackServer } from "./callback-server";
import { generatePKCE, generateState } from "./pkce";
import { runNodeTokenRequest } from "./token-node-request";
import { fetchProfile } from "../usage";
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
  const command = getOpenBrowserCommand(url);
  // B-W7-122: a failed launch used to vanish into an empty exec callback and
  // a silent catch - the login flow announced "waiting for browser
  // authorization" and the user was stranded without the authorize URL.
  // Launch failures now surface typed, naming the command and the authorize
  // URL to open manually (mirrors the cli B-W7-141 fix). The best-effort
  // nature stays: the OAuth flow can continue with manual URL entry, so a
  // failed launch never throws.
  const reportFailure = (detail: string): void => {
    console.error(`Browser launch failed (${command}: ${detail}); open the authorize URL manually: ${url}`);
  };
  try {
    browserExec(command, (error) => {
      if (error) reportFailure(error.message);
    });
  } catch (error) {
    reportFailure(error instanceof Error ? error.message : String(error));
  }
}

function resolveStoredClaudeIdentity(tokens: TokenResponse): Pick<StoredAccount, "accountId" | "accountUuid" | "deviceId"> {
  const localIdentity = claudeCodeIntegration.loadIdentity();
  const tokenAccountUuid = tokens.account?.uuid;
  const localAccountUuid = localIdentity.accountUuid;

  // B-W7-54 (redesigned): identity continuity comes from persistence, not
  // refusal. The token uuid wins (continuity to the Anthropic-side
  // identity); otherwise the locally stored uuid stands; the bootstrap
  // case - a fresh login where neither source carries a uuid - mints a
  // fresh uuid AND persists it to the local identity store, so the NEXT
  // login reads the same identity instead of churning (the old
  // mint-without-persist broke identity continuity on every re-login; the
  // throw-based intermediate fix broke fresh logins outright). The
  // deviceId mint stays legitimate bootstrap behaviour.
  const accountUuid = tokenAccountUuid || localAccountUuid || randomUUID();
  if (!tokenAccountUuid && !localAccountUuid) {
    claudeCodeIntegration.persistIdentityAccountUuid(accountUuid);
  }
  const deviceId = localIdentity.deviceId || randomUUID();

  return {
    accountId: accountUuid,
    accountUuid,
    deviceId,
  };
}

// Exported for the v2.4.1 plugin definition (src/v241/authorize.ts) - the
// 2.4.x loader registers OAuth methods through ctx domains instead of the
// v1 hooks plane, and its authorize handler needs the PKCE URL builder.
export function buildAuthorizeUrl(params: {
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

// Exported for the v2.4.1 plugin definition (src/v241/authorize.ts).
export async function exchangeCodeForTokens(params: {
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
    // B-W7-123: the post-exchange usage fetch was removed as dead code. Its
    // result was discarded from birth (cb9c1c3) - nothing in the
    // login→store path (addAccount / persistFallback /
    // replaceAccountCredentials metadata) carries usage, and the usage cache
    // is populated exclusively by the quota-check flow
    // (checkAccountQuota → applyUsageCache*, which fetches usage fresh on
    // demand). fetchUsage also never rejects (fully wrapped, returns
    // {ok:false, reason}), so the surrounding catch was unreachable. No
    // consumer could observe the call's removal.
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
  setBrowserExecForTest(next: BrowserExec | null): void {
    browserExec = next ?? ((command, callback) => {
      exec(command, callback);
    });
  },
};
