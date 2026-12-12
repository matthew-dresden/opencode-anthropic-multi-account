import { AccountManager } from "../accounts/manager";
import { AccountStore } from "../accounts/store";
import {
  buildAuthorizeUrl,
  detectOAuthConfig,
  exchangeCodeForTokens,
  TokenExchangeError,
  TokenRefreshError,
} from "../oauth/anthropic-oauth";
import { generatePKCE, generateState } from "../oauth/pkce";
import { refreshToken } from "../oauth/token";
import { deliverLogWithStderrFallback } from "../shared/log-delivery";
import { createEmptyPoolAuth } from "./empty-auth";
import { METHOD_ID } from "./integration-registration";
import type { AccountMetadataPatch, AddAccountResult } from "opencode-multi-account-core";
import type {
  PluginClient,
  TokenResponse,
  TokenRefreshResult,
} from "../shared/types";
import type { CredentialOAuth, IntegrationOAuthAuthorization } from "./types";

/**
 * Redirect used for the "code" flow: the Claude console callback page displays the
 * authorization code (as `code#state`) for the user to paste into the host dialog.
 *
 * A constant, not configuration (AzDO 2940 note): the fork's detected OAuth config
 * exposes no redirect field - `loadOAuthConfig` yields only `clientId`, `authorizeUrl`
 * and `scopes` - so the redirect URI cannot ride the config. The console callback URL
 * is the fixed redirect of the Anthropic OAuth "code" flow, and the token exchange
 * (src/oauth/anthropic-oauth.ts) must receive the identical value, so both call sites
 * share this constant.
 */
const CODE_MODE_REDIRECT_URI = "https://console.anthropic.com/oauth/code/callback";

export interface AuthorizeDeps {
  /** Defaults to the fork's detected Claude Code OAuth config. */
  loadOAuthConfig?: () => Promise<{ clientId: string; authorizeUrl: string; scopes: string }>;
  /** Defaults to the fork's PKCE code exchange (src/oauth/anthropic-oauth.ts). */
  exchangeCode?: (params: {
    code: string;
    codeVerifier: string;
    state: string;
    redirectUri: string;
  }) => Promise<TokenResponse>;
  /** The log and auth-sync channel; required so no channel is a silent no-op. */
  client: PluginClient;
}

const RE_LOGIN_REMEDIATION =
  "re-run `opencode auth login`, choose Anthropic, then the \"Claude Multi-Auth\" method, approve access, "
  + "and paste the code#state value exactly as the page displays it";

type PasteRejection = "missing-separator" | "empty-code" | "empty-state" | "state-mismatch";

const PASTE_REJECTION_DETAIL: Record<PasteRejection, string> = {
  "missing-separator": "the pasted value has no # separator",
  "empty-code": "the pasted value has an empty code before the # separator",
  "empty-state": "the pasted value has an empty state after the # separator",
  "state-mismatch": "the pasted state does not match the state of this login attempt",
};

/**
 * Only the `code#state` form is accepted, and the state must equal the one this login
 * attempt generated. The expected state is never echoed in the error text.
 */
function splitPastedCode(raw: string, expectedState: string): { code: string; state: string } {
  const reject = (reason: PasteRejection): never => {
    throw new TokenExchangeError(
      `v241 authorize callback: the pasted authorization code is not acceptable (${PASTE_REJECTION_DETAIL[reason]}; the required form is code#state). `
        + `Remediation: ${RE_LOGIN_REMEDIATION}.`,
    );
  };

  const value = raw.trim();
  const hashIndex = value.indexOf("#");
  if (hashIndex === -1) return reject("missing-separator");

  const code = value.slice(0, hashIndex);
  const state = value.slice(hashIndex + 1);
  if (code.length === 0) return reject("empty-code");
  if (state.length === 0) return reject("empty-state");
  if (state !== expectedState) return reject("state-mismatch");
  return { code, state };
}

/**
 * Surfaces every AddAccountResult variant. The credential is valid in each non-added
 * outcome (the pool already holds, or has just replaced, the same account), so the
 * outcome is logged explicitly instead of failing the login; the switch is exhaustive,
 * so a new library variant fails compilation here.
 */
async function reportAddAccountOutcome(client: PluginClient, result: AddAccountResult): Promise<void> {
  if (result.added) return;
  switch (result.reason) {
    case "duplicate-refresh-token":
      await deliverLogWithStderrFallback(client, {
        level: "warn",
        message: "The account is already in the pool (same refresh token); the pool is unchanged. Run the login again with a different Claude account to add another.",
        extra: { reason: result.reason, existingUuid: result.existingUuid },
      });
      return;
    case "credentials-replaced":
      await deliverLogWithStderrFallback(client, {
        level: "info",
        message: "The pooled account for this email was re-authenticated; its stored credentials were replaced and no new account was added.",
        extra: { reason: result.reason, existingUuid: result.existingUuid },
      });
      return;
    case "store-duplicate":
      await deliverLogWithStderrFallback(client, {
        level: "warn",
        message: "The account was added concurrently by another process; the pool is unchanged here and already holds it.",
        extra: { reason: result.reason },
      });
      return;
    default: {
      const unreachable: never = result;
      throw new TokenExchangeError(`v241 authorize callback: unhandled AddAccountResult ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * Builds the 2.4.x `authorize` handler. Reuses the fork's PKCE primitives and the
 * existing code-exchange routine; the exchanged account enters the pool store through
 * the fork's `AccountManager.addAccount` path (same route as the v1 auth UX).
 */
export function createAuthorize(deps: AuthorizeDeps): () => Promise<IntegrationOAuthAuthorization> {
  const loadOAuthConfig = deps.loadOAuthConfig ?? (async () => await detectOAuthConfig());
  const exchangeCode = deps.exchangeCode ?? exchangeCodeForTokens;
  const client = deps.client;

  return async function authorize(): Promise<IntegrationOAuthAuthorization> {
    const config = await loadOAuthConfig();
    const { verifier, challenge } = generatePKCE();
    const state = generateState();

    const url = buildAuthorizeUrl({
      authorizeUrl: config.authorizeUrl,
      clientId: config.clientId,
      scopes: config.scopes,
      redirectUri: CODE_MODE_REDIRECT_URI,
      codeChallenge: challenge,
      state,
    });

    return {
      url,
      instructions:
        "Open the URL in a browser, sign in to the account to add, approve access, and paste the authorization code shown after approval (code#state).",
      mode: "code",
      callback: async (rawCode: string): Promise<CredentialOAuth> => {
        const { code, state: pastedState } = splitPastedCode(rawCode, state);

        const tokens = await exchangeCode({
          code,
          codeVerifier: verifier,
          state: pastedState,
          redirectUri: CODE_MODE_REDIRECT_URI,
        });

        if (!tokens.refresh_token) {
          throw new TokenExchangeError(
            "v241 authorize callback: the token exchange returned no refresh_token, so the account cannot be rotated and was NOT added to the pool and no credential was returned. "
              + `Remediation: ${RE_LOGIN_REMEDIATION}; if it persists, the Claude OAuth client in use is not approved to issue refresh tokens.`,
          );
        }

        const credential: CredentialOAuth = {
          type: "oauth",
          // Required by the 2.4.x Credential.OAuth schema; the host's auto-refresh
          // lookup keys on this value (core/src/integration.ts).
          methodID: METHOD_ID,
          access: tokens.access_token,
          refresh: tokens.refresh_token,
          // The fork stores epoch ms: now + expires_in (seconds) * 1000 (src/oauth/anthropic-oauth.ts loginWithOAuth).
          expires: Date.now() + tokens.expires_in * 1000,
        };

        // Enter the pool through the fork's own account-creation path (owner login writes
        // the pool store; the credential surface is returned to the host from this value).
        // The manager is created with an empty seed auth (see createEmptyPoolAuth) so the
        // addAccount below keeps the email/metadata.
        const metadata: AccountMetadataPatch = {
          accountId: tokens.account?.uuid,
          accountUuid: tokens.account?.uuid,
        };
        const manager = await AccountManager.create(new AccountStore(), createEmptyPoolAuth(), client);
        const outcome = await manager.addAccount(credential, tokens.account?.email_address, metadata);
        await reportAddAccountOutcome(client, outcome);

        return credential;
      },
    };
  };
}

export interface RefreshDeps {
  /** Defaults to the fork's mutex-guarded refresh routine (src/oauth/token.ts). */
  refreshTokenFn?: (
    currentRefreshToken: string,
    accountId: string,
    client: PluginClient,
  ) => Promise<TokenRefreshResult>;
  /** The log and auth-sync channel; required so no channel is a silent no-op. */
  client: PluginClient;
}

/**
 * Maps a 2.4.x `Credential.OAuth` through the fork's refresh routine and updates the
 * matching pool store entry. A credential the pool cannot track fails typed BEFORE the
 * refresh runs: refreshing would rotate the server-side refresh token while the pool
 * kept the stale one, stranding the account.
 *
 * AzDO 2940: the refresh-and-store-update runs through the pool store's own
 * `refreshAccountCredentials` - the one implementation the runtime's proactive refresh
 * queue uses - instead of a hand-rolled store read/write. That buys the two guards the
 * hand-rolled version lacked: a directory lock (concurrent refreshes cannot
 * double-consume the same server-side refresh token) and credential-snapshot matching
 * (a pool that rotated its own copy while the refresh was on the wire yields the
 * pool's newer credential instead of being clobbered by the loser's patch).
 */
export function createRefresh(deps: RefreshDeps): (credential: CredentialOAuth) => Promise<CredentialOAuth> {
  const refreshTokenFn = deps.refreshTokenFn ?? refreshToken;
  const client = deps.client;

  return async function refresh(credential: CredentialOAuth): Promise<CredentialOAuth> {
    const store = new AccountStore();
    const storage = await store.load();
    const existing = storage.accounts.find((account) => account.refreshToken === credential.refresh);
    // The accountId feeds the refresh log and the in-flight mutex key: it is the pool
    // uuid, NEVER a credential value (a raw refresh token would reach the logs).
    if (!existing?.uuid) {
      throw new TokenRefreshError(
        "v241 refresh: the credential's refresh token is not in the account pool (the pool was reset, or the pool rotated its own copy), "
          + "so no refresh was attempted and the stored refresh token was not consumed. "
          + `Remediation: ${RE_LOGIN_REMEDIATION}.`,
      );
    }
    const accountId = existing.uuid;

    const credentials = await store.readCredentials(accountId);
    if (!credentials) {
      throw new TokenRefreshError(
        "v241 refresh: the credential's refresh token is not in the account pool (the pool was reset, or the pool rotated its own copy), "
          + "so no refresh was attempted and the stored refresh token was not consumed. "
          + `Remediation: ${RE_LOGIN_REMEDIATION}.`,
      );
    }

    const { result, account } = await store.refreshAccountCredentials(
      accountId,
      credentials,
      (currentRefreshToken) => refreshTokenFn(currentRefreshToken, accountId, client),
    );

    // A vanished pool entry is its own failure, distinct from a refresh the
    // endpoint refused. It vanished either before the store's refresh lock
    // admitted this call (the store's permanent not-found: no refresh ran, no
    // token was consumed) or while the refresh was in flight (the rotated
    // tokens had nowhere to land); both fail typed with the remediation.
    if (!account) {
      const vanishedReason = result.ok || !result.permanent
        ? "v241 refresh: the pool entry disappeared while the refresh was in flight, so the rotated refresh token could not be stored. "
        : "v241 refresh: the pool entry disappeared before the refresh ran (the store's refresh lock found the entry already gone), so no refresh was attempted and no token was consumed. ";
      throw new TokenRefreshError(`${vanishedReason}Remediation: ${RE_LOGIN_REMEDIATION}.`);
    }
    // The classified detail (status + endpoint message) is logged by the refresh
    // routine itself (src/oauth/token.ts, fail-loud on the app channel); the result
    // carries only the permanence class, so the host-facing error names the class
    // and points at the log.
    if (!result.ok) {
      const failureClass = result.permanent ? "permanent" : "transient";
      throw new TokenRefreshError(
        `Token refresh failed (class=${failureClass}); see the plugin app log for the classified status and endpoint detail. `
          + (result.permanent
            ? `Remediation: the refresh token is no longer accepted; ${RE_LOGIN_REMEDIATION}.`
            : "Remediation: retry; a persistent transient failure means the token endpoint is unreachable."),
      );
    }
    const patch = result.patch;

    return {
      type: "oauth",
      methodID: METHOD_ID,
      access: patch.accessToken,
      refresh: patch.refreshToken ?? credential.refresh,
      expires: patch.expiresAt,
    };
  };
}
