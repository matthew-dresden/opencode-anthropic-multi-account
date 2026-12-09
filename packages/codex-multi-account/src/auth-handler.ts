import * as v from "valibot";
import { AccountManager } from "./account-manager";
import { isTokenExpired } from "./token";
import { getConfig, updateConfigField } from "./config";
import { isTTY } from "./ui/ansi";
import { showAuthMenu, showManageAccounts, showMethodSelect, showResetCreditAccountSelect, showStrategySelect, printQuotaError, printQuotaReport } from "./ui/auth-menu";
import { createMinimalClient, getAccountLabel, showToast as showPluginToast } from "./utils";
import { fetchUsage, fetchProfile, derivePlanTier } from "./usage";
import {
  CodexRateLimitResetError,
  consumeCodexRateLimitResetCredit,
  fetchCodexRateLimitResetCredits,
  type CodexRateLimitResetCredit,
} from "./reset-credits";
import { AccountStore } from "./account-store";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { execFile } from "node:child_process";
import {
  startOAuthServer,
  stopOAuthServer,
  waitForOAuthCallback,
  generatePKCE,
  generateState,
  buildAuthorizeUrl,
  extractAccountId,
} from "./oauth";
import { OAUTH_ISSUER, OPENAI_CLIENT_ID } from "./constants";
import type { ManagedAccount, OAuthCredentials, PluginClient, StoredAccount, TokenResponse } from "./types";
import { TokenResponseSchema } from "./types";
import { captureRateLimitRevision, errorMessage } from "opencode-multi-account-core";

type OAuthCallbackResponse =
  | ({ type: "success" } & { refresh: string; access: string; expires: number; accountId?: string })
  | { type: "failed" };

export interface OAuthFlowResult {
  url: string;
  instructions: string;
  method: "auto";
  callback(): Promise<OAuthCallbackResponse>;
}

/**
 * Typed partial failure (B-W7-05): the OAuth flow succeeded (a refresh
 * token was minted) but the fallback account-store write failed, so the
 * credential was never persisted. Carries the account id, the store's
 * sanitized error message, and the remediation; never claims success.
 */
export class PersistFallbackError extends Error {
  readonly accountId?: string;

  constructor(options: { accountId?: string; storeError: unknown }) {
    const storeMessage = options.storeError instanceof Error
      ? options.storeError.message
      : "unknown account-store error";
    super(
      "The account was authenticated but NOT stored"
      + ` (the account-store write failed: ${storeMessage}).`
      + (options.accountId ? ` Account id: ${options.accountId}.` : "")
      + " The OAuth refresh token was minted but not persisted."
      + " Re-run the login to store the account; repair the store first if it is corrupt.",
      { cause: options.storeError },
    );
    this.name = "PersistFallbackError";
    this.accountId = options.accountId;
    Object.setPrototypeOf(this, PersistFallbackError.prototype);
  }
}

/**
 * Typed failure (B-W7-31): the OAuth flow minted a refresh token, but the
 * account record carries no uuid, so there is no stored account on which the
 * new credentials could be replaced. The re-auth flow fails loud and typed -
 * naming the account and the missing identity - instead of printing success
 * over a silently skipped credential replacement.
 */
export class ReauthIdentityMissingError extends Error {
  readonly accountLabel: string;

  constructor(options: { accountLabel: string; accountIndex?: number }) {
    const identity = options.accountIndex !== undefined
      ? `${options.accountLabel} (position ${options.accountIndex + 1})`
      : options.accountLabel;
    super(
      `The re-authenticated credentials for ${identity} could NOT be saved:`
      + " the account record has no uuid, so there is no stored account to replace the credentials on."
      + " The OAuth refresh token was minted but NOT persisted."
      + " Delete the account, re-add it to mint a fresh identity, and run the re-auth again.",
    );
    this.name = "ReauthIdentityMissingError";
    this.accountLabel = options.accountLabel;
    Object.setPrototypeOf(this, ReauthIdentityMissingError.prototype);
  }
}

const DeviceUserCodeResponseSchema = v.object({
  device_code: v.string(),
  user_code: v.string(),
  expires_in: v.number(),
  interval: v.optional(v.number()),
});

type DeviceUserCodeResponse = v.InferOutput<typeof DeviceUserCodeResponseSchema>;

function makeFailedFlowResult(message: string): OAuthFlowResult {
  return {
    url: "",
    instructions: message,
    method: "auto",
    callback: async () => ({ type: "failed" }),
  };
}

function normalizeMethod(method?: "browser" | "headless"): "browser" | "headless" {
  return method === "headless" ? "headless" : "browser";
}

function toCallbackResponse(tokens: TokenResponse): OAuthCallbackResponse {
  if (!tokens.refresh_token) {
    return { type: "failed" };
  }

  return {
    type: "success",
    refresh: tokens.refresh_token,
    access: tokens.access_token,
    expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    accountId: extractAccountId(tokens),
  };
}

async function pollDeviceAuthToken(startResult: DeviceUserCodeResponse): Promise<TokenResponse> {
  const expiresAt = Date.now() + startResult.expires_in * 1000;
  let intervalMs = Math.max(1, startResult.interval ?? 5) * 1000;

  while (Date.now() < expiresAt) {
    const response = await fetch(`${OAUTH_ISSUER}/api/accounts/deviceauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: OPENAI_CLIENT_ID,
        device_code: startResult.device_code,
      }),
    });

    if (response.ok) {
      return v.parse(TokenResponseSchema, await response.json());
    }

    const payload = await response.json().catch(() => ({} as Record<string, unknown>));
    const error = typeof payload.error === "string" ? payload.error : "";

    if (error === "authorization_pending") {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      continue;
    }

    if (error === "slow_down") {
      intervalMs += 5000;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      continue;
    }

    if (error === "expired_token") {
      throw new Error("Device code expired. Start authentication again.");
    }

    if (error === "access_denied") {
      throw new Error("Device authorization denied by user.");
    }

    throw new Error(`Device token polling failed: ${response.status}`);
  }

  throw new Error("Device authorization timed out");
}

async function startBrowserAuth(): Promise<OAuthFlowResult> {
  const { redirectUri } = await startOAuthServer();
  const pkce = await generatePKCE();
  const state = generateState();
  const authUrl = buildAuthorizeUrl(redirectUri, pkce, state);

  return {
    url: authUrl,
    instructions: "Complete authorization in your browser.",
    method: "auto",
    callback: async () => {
      try {
        const tokens = await waitForOAuthCallback(pkce, state);
        return toCallbackResponse(tokens);
      } finally {
        stopOAuthServer();
      }
    },
  };
}

async function startDeviceAuth(): Promise<OAuthFlowResult> {
  const response = await fetch(`${OAUTH_ISSUER}/api/accounts/deviceauth/usercode`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ client_id: OPENAI_CLIENT_ID }),
  });

  if (!response.ok) {
    throw new Error(`Failed to start device authorization: ${response.status}`);
  }

  const startResult = v.parse(DeviceUserCodeResponseSchema, await response.json());

  return {
    url: `${OAUTH_ISSUER}/codex/device`,
    instructions: `Enter code: ${startResult.user_code}`,
    method: "auto",
    callback: async () => {
      const tokens = await pollDeviceAuthToken(startResult);
      return toCallbackResponse(tokens);
    },
  };
}

async function startFlow(method?: "browser" | "headless"): Promise<OAuthFlowResult> {
  if (normalizeMethod(method) === "headless") {
    return startDeviceAuth();
  }
  return startBrowserAuth();
}

export function wrapCallbackWithAccountReplace(
  result: OAuthFlowResult,
  manager: AccountManager,
  targetAccount: ManagedAccount,
): OAuthFlowResult {
  const originalCallback = result.callback;
  return {
    ...result,
    callback: async function () {
      const code = arguments.length > 0 ? (arguments[0] as string) : undefined;
      const callbackResult = await (originalCallback as (code?: string) => Promise<OAuthCallbackResponse>)(code);

      if (callbackResult?.type === "success" && callbackResult.refresh) {
        const auth: OAuthCredentials = {
          type: "oauth",
          refresh: callbackResult.refresh,
          access: callbackResult.access,
          expires: callbackResult.expires,
        };

        const label = getAccountLabel(targetAccount);

        if (!targetAccount.uuid) {
          // Fail loud (B-W7-31): a uuid-less account has no stored record on
          // which to replace credentials. Skipping the replacement and still
          // printing success would lie to the operator, so the flow fails
          // typed, naming the account and the missing identity.
          throw new ReauthIdentityMissingError({
            accountLabel: label,
            accountIndex: targetAccount.index,
          });
        }
        await manager.replaceAccountCredentials(targetAccount.uuid, auth);

        console.log(`\n✅ ${label} re-authenticated successfully.\n`);
      }

      return callbackResult;
    },
  };
}

function wrapCallbackWithManagerSync(
  result: OAuthFlowResult,
  manager: AccountManager | null,
): OAuthFlowResult {
  const originalCallback = result.callback;
  return {
    ...result,
    callback: async function () {
      const code = arguments.length > 0 ? (arguments[0] as string) : undefined;
      const callbackResult = await (originalCallback as (code?: string) => Promise<OAuthCallbackResponse>)(code);

      if (callbackResult?.type === "success" && callbackResult.refresh) {
        const auth: OAuthCredentials = {
          type: "oauth",
          refresh: callbackResult.refresh,
          access: callbackResult.access,
          expires: callbackResult.expires,
        };

        if (manager) {
          // Typed outcome (B-W7-68 caller migration): the count-comparison
          // probe is gone - the added/duplicate discrimination comes from
          // the typed result, never from a cache-derived count delta.
          const outcome = await manager.addAccount(auth);
          const totalAccounts = manager.getAccounts().length;

          if (outcome.added) {
            console.log(`\n✅ Account added to multi-auth pool (${totalAccounts} total).\n`);
          } else if (outcome.reason === "credentials-replaced") {
            console.log(`\n🔄 Credentials updated for an existing account in multi-auth pool (${totalAccounts} total).\n`);
          } else {
            console.log(`\nℹ️  Account already exists in multi-auth pool (${totalAccounts} total).\n`);
          }
        } else {
          // Partial failure (B-W7-05): the token was minted but the store
          // write failed. The typed failure propagates to the operator and
          // the success print fires only after the write succeeds - the
          // same contract as the manager path, where an addAccount error
          // propagates out of the callback.
          const outcome = await persistFallback(auth, callbackResult.accountId);
          if (!outcome.persisted) {
            if ("duplicate" in outcome) {
              // Honest no-op (B-W7-68 caller migration): the store already
              // holds these credentials - the insert did not happen, so the
              // caller reports the duplicate instead of claiming a save.
              console.log("\nℹ️  Account already exists in the local account store (not re-added).\n");
            } else {
              throw outcome.failure;
            }
          } else {
            console.log("\n✅ Account saved.\n");
          }
        }
      }

      return callbackResult;
    },
  };
}

function promptYesNo(message: string): Promise<boolean> {
  if (!isTTY()) return Promise.resolve(false);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "y");
    });
  });
}

export function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "rundll32.exe"
    : "xdg-open";
  const args = process.platform === "win32"
    ? ["url.dll,FileProtocolHandler", url]
    : [url];
  // Fail loud (B-W7-30): a browser-spawn failure must not sit silently
  // under a 5-minute OAuth wait - the operator learns immediately that the
  // URL must be opened by hand.
  execFile(command, args, { windowsHide: true }, (error) => {
    if (error) {
      console.error(
        `[codex-multi-account] failed to open the browser with ${command}: ${errorMessage(error)}. Open the OAuth URL manually: ${url}`,
      );
    }
  });
}

async function addMoreAccountsLoop(
  manager: AccountManager,
): Promise<void> {
  while (true) {
    const currentCount = manager.getAccounts().length;
    const shouldAdd = await promptYesNo(`Add another account? (${currentCount} added) (y/n): `);
    if (!shouldAdd) break;

    const methodResult = await selectMethodAndStartFlow();
    if (!methodResult) break;

    // B-W7-145: the former try/catch here wrapped the plain property read
    // `methodResult.flow`, which cannot throw - `methodResult` is guaranteed
    // non-null by the guard above, so the handler was dead code. The real
    // throwing await (`flow.callback()`) keeps its own live handler below.
    const flow = methodResult.flow;

    if (flow.url) {
      openBrowser(flow.url);
    }
    if (flow.instructions) {
      console.log(`\n${flow.instructions}\n`);
    }

    let callbackResult: OAuthCallbackResponse;
    try {
      callbackResult = await flow.callback();
    } catch {
      console.log("\n❌ Authentication failed.\n");
      break;
    }

    if (callbackResult?.type !== "success" || !("refresh" in callbackResult)) {
      console.log("\n❌ Authentication failed.\n");
      break;
    }

    const auth: OAuthCredentials = {
      type: "oauth",
      refresh: callbackResult.refresh,
      access: callbackResult.access,
      expires: callbackResult.expires,
    };

    // Typed outcome (B-W7-68 caller migration): the count-comparison
    // probe is gone - the added/duplicate discrimination comes from the
    // typed result, never from a cache-derived count delta.
    const outcome = await manager.addAccount(auth);
    const totalAccounts = manager.getAccounts().length;

    if (outcome.added) {
      console.log(`\n✅ Account added to multi-auth pool (${totalAccounts} total).\n`);
    } else if (outcome.reason === "credentials-replaced") {
      console.log(`\n🔄 Credentials updated for an existing account in multi-auth pool (${totalAccounts} total).\n`);
    } else {
      console.log(`\nℹ️  Account already exists in multi-auth pool (${totalAccounts} total).\n`);
    }
  }
}

/**
 * The fallback persist's outcome (B-W7-05): the caller must check it so the
 * "Account saved" print never follows a failed store write - and, since the
 * B-W7-68 caller migration, never follows a concurrent-duplicate no-op
 * either: the store's honest boolean drives both.
 */
type PersistFallbackOutcome =
  | { persisted: true }
  | { persisted: false; duplicate: true }
  | { persisted: false; failure: PersistFallbackError };

async function persistFallback(auth: OAuthCredentials, accountId?: string): Promise<PersistFallbackOutcome> {
  try {
    const store = new AccountStore();
    const now = Date.now();
    const account: StoredAccount = {
      uuid: randomUUID(),
      accountId,
      refreshToken: auth.refresh,
      accessToken: auth.access,
      expiresAt: auth.expires,
      addedAt: now,
      lastUsed: now,
      enabled: true,
      planTier: "",
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
    };
    const inserted = await store.addAccount(account);
    if (!inserted) {
      // Honest no-op (B-W7-68 caller migration): the store already holds
      // these credentials (a concurrent writer inserted them) - the insert
      // did not happen, so the active pointer never moves to the
      // never-inserted row and the caller never claims "Account saved."
      return { persisted: false, duplicate: true };
    }
    await store.setActiveUuid(account.uuid);
  } catch (error) {
    // The store write failed (e.g. CorruptStorageError on a corrupt store):
    // surface the typed partial failure - never swallow it, never claim
    // success. The cause chain keeps the store's typed error; the message
    // carries only the store's operator-facing text, never a token.
    return {
      persisted: false,
      failure: new PersistFallbackError({ accountId, storeError: error }),
    };
  }
  return { persisted: true };
}

async function selectMethodAndStartFlow(): Promise<{ flow: OAuthFlowResult; method: "browser" | "headless" } | null> {
  if (!isTTY()) {
    const flow = await startFlow("browser");
    return { flow, method: "browser" };
  }

  const selected = await showMethodSelect();
  if (!selected) return null;

  const flow = await startFlow(selected);
  return { flow, method: selected };
}

export async function handleAuthorize(
  manager: AccountManager | null,
  inputs?: Record<string, string>,
  client?: PluginClient,
): Promise<OAuthFlowResult> {
  if (!inputs || !isTTY()) {
    return wrapCallbackWithManagerSync(await startFlow("browser"), manager);
  }

  const effectiveManager = manager ?? await loadManagerFromDisk(client);
  if (!effectiveManager || effectiveManager.getAccounts().length === 0) {
    const result = await selectMethodAndStartFlow();
    if (!result) return makeFailedFlowResult("Authentication cancelled");
    return wrapCallbackWithManagerSync(result.flow, manager);
  }

  return runAccountManagementMenu(effectiveManager, client);
}

async function loadManagerFromDisk(client?: PluginClient): Promise<AccountManager | null> {
  const store = new AccountStore();
  const stored = await store.load();
  if (stored.accounts.length === 0) return null;
  const emptyAuth: OAuthCredentials = { type: "oauth", refresh: "", access: "", expires: 0 };
  const mgr = await AccountManager.create(store, emptyAuth, client);
  return mgr;
}

async function runAccountManagementMenu(
  manager: AccountManager,
  client?: PluginClient,
): Promise<OAuthFlowResult> {
  while (true) {
    const allAccounts = manager.getAccounts();
    const menuAction = await showAuthMenu(allAccounts);

    switch (menuAction.type) {
      case "add": {
        const result = await selectMethodAndStartFlow();
        if (!result) continue;
        return wrapCallbackWithManagerSync(result.flow, manager);
      }

      case "check-quotas":
        await handleCheckQuotas(manager, client);
        continue;

      case "reset-credit":
        await handleResetCreditMenu(manager, client);
        continue;

      case "manage": {
        const result = await showManageAccounts(allAccounts);
        if (result.action === "back" || result.action === "cancel") continue;
        const manageResult = await handleManageAction(manager, result.action, result.account, client);
        if (manageResult.triggerOAuth) {
          const methodResult = await selectMethodAndStartFlow();
          if (!methodResult) continue;
          return wrapCallbackWithAccountReplace(methodResult.flow, manager, manageResult.account);
        }
        continue;
      }

      case "load-balancing":
        await handleLoadBalancing();
        continue;

      case "delete-all": {
        await manager.clearAllAccounts();
        console.log("\nAll accounts deleted.\n");
        const result = await selectMethodAndStartFlow();
        if (!result) return makeFailedFlowResult("Authentication cancelled");
        return wrapCallbackWithManagerSync(result.flow, manager);
      }

      case "cancel":
        return makeFailedFlowResult("Authentication cancelled");
    }
  }
}

async function handleCheckQuotas(manager: AccountManager, client?: PluginClient): Promise<void> {
  await manager.refresh();
  const accounts = manager.getAccounts();
  const effectiveClient = client ?? createMinimalClient();
  if (client) manager.setClient(client);
  console.log(`\n📊 Checking quotas for ${accounts.length} account(s)...\n`);

  for (const account of accounts) {
    if (account.isAuthDisabled || !account.accessToken || isTokenExpired(account)) {
      if (!account.uuid) {
        printQuotaError(account, "Missing account UUID");
        continue;
      }

      const result = await manager.ensureValidToken(account.uuid, effectiveClient);
      if (!result.ok) {
        printQuotaError(account, account.isAuthDisabled
          ? `${account.authDisabledReason ?? "Auth disabled"} (refresh failed)`
          : "Failed to refresh token");
        continue;
      }

      await manager.refresh();
    }

    const freshAccounts = manager.getAccounts();
    const freshAccount = freshAccounts.find((candidate) => candidate.uuid === account.uuid);

    if (!freshAccount?.accessToken) {
      printQuotaError(account, "No access token available");
      continue;
    }

    const usageObservedAt = Date.now();
    const expectedRateLimitRevision = captureRateLimitRevision(freshAccount);
    const usageResult = await fetchUsage(freshAccount.accessToken, freshAccount.accountId);
    if (!usageResult.ok) {
      printQuotaError(freshAccount, `Failed to fetch usage: ${usageResult.reason}`);
      continue;
    }

    if (freshAccount.uuid) {
      if (manager.applyUsageCacheAtRevision) {
        await manager.applyUsageCacheAtRevision(freshAccount.uuid, usageResult.data, {
          observedAt: usageObservedAt,
          expectedRateLimitRevision,
        });
      } else {
        await manager.applyUsageCache(freshAccount.uuid, usageResult.data, {
          observedAt: usageObservedAt,
          expectedRateLimitObservedAt: expectedRateLimitRevision,
        });
      }
    }

    // Determine plan: JWT profile first, WHAM plan_type as fallback
    const profileResult = fetchProfile(freshAccount.accessToken);
    let email = freshAccount.email;
    let planTier = freshAccount.planTier ?? "";

    if (profileResult.ok) {
      email = profileResult.data.email ?? email;
      planTier = profileResult.data.planTier;
    }

    // If JWT didn't have plan info, use WHAM plan_type as fallback
    if ((!planTier || planTier === "free") && usageResult.planType) {
      planTier = derivePlanTier(usageResult.planType);
    }

    const profileData = { email, planTier };
    if (freshAccount.uuid) {
      await manager.applyProfileCache(freshAccount.uuid, profileData);
    }

    const reportAccount = { ...freshAccount, email, planTier };
    printQuotaReport(reportAccount, usageResult.data);
  }
}

async function handleResetCreditMenu(manager: AccountManager, client?: PluginClient): Promise<void> {
  await manager.refresh();
  const account = await showResetCreditAccountSelect(manager.getAccounts());
  if (!account) return;

  await handleResetCreditForAccount(manager, account, client);
}

async function handleResetCreditForAccount(
  manager: AccountManager,
  account: ManagedAccount,
  client?: PluginClient,
): Promise<void> {
  const label = getAccountLabel(account);

  if (!account.uuid) {
    console.log(`\n❌ ${label} cannot redeem reset credits: missing account UUID.\n`);
    return;
  }

  if (account.isAuthDisabled) {
    console.log(`\n❌ ${label} auth is disabled. Re-authenticate before redeeming a reset credit.\n`);
    return;
  }

  const effectiveClient = client ?? createMinimalClient();
  if (client) manager.setClient(client);

  const needsAccountIdRefresh = needsResetCreditAccountIdRefresh(account);

  let lookupUuid = account.uuid;
  if (!account.accessToken || isTokenExpired(account) || needsAccountIdRefresh) {
    console.log(`\nRefreshing token for ${label}...\n`);
    const result = needsAccountIdRefresh
      ? await manager.retryAuth(account.uuid, effectiveClient)
      : await manager.ensureValidToken(account.uuid, effectiveClient);
    if (!result.ok) {
      console.log(`\n❌ ${label} cannot redeem reset credits: failed to refresh token.\n`);
      await showResetCreditToast(client, "error", `${label}: failed to refresh token`);
      return;
    }
    lookupUuid = result.patch.uuid ?? lookupUuid;
    await manager.refresh();
  }

  await manager.refresh();
  const freshAccounts = manager.getAccounts();
  const freshAccount = freshAccounts.find((candidate) => candidate.uuid === lookupUuid)
    ?? freshAccounts.find((candidate) => candidate.uuid === account.uuid);

  if (!freshAccount?.accessToken || !freshAccount.uuid) {
    console.log(`\n❌ ${label} cannot redeem reset credits: no access token available.\n`);
    return;
  }

  const chatgptAccountId = freshAccount.accountId
    ?? extractAccountId({ access_token: freshAccount.accessToken });
  if (!chatgptAccountId) {
    console.log(`\n❌ ${label} cannot redeem reset credits: no ChatGPT account id available.\n`);
    return;
  }

  try {
    console.log(`\n🔎 Checking reset credits for ${getAccountLabel(freshAccount)}...\n`);
    const status = await fetchCodexRateLimitResetCredits({
      accessToken: freshAccount.accessToken,
      chatgptAccountId,
    });

    printResetCreditStatus(freshAccount, status.credits, status.availableCount);

    const credit = status.credits.find(isAvailableResetCredit);
    if (!credit) {
      console.log("No available reset credit found. Nothing was redeemed.\n");
      await showResetCreditToast(client, "info", `${getAccountLabel(freshAccount)}: no available reset credit`);
      return;
    }

    const shouldRedeem = await promptYesNo(
      `Redeem "${credit.title ?? credit.id}" for ${getAccountLabel(freshAccount)} now? (y/n): `,
    );
    if (!shouldRedeem) {
      console.log("\nReset credit redemption cancelled. Nothing was redeemed.\n");
      return;
    }

    const redeemResult = await consumeCodexRateLimitResetCredit({
      accessToken: freshAccount.accessToken,
      chatgptAccountId,
      creditId: credit.id,
    });

    const expectedRateLimitRevision = captureRateLimitRevision(freshAccount);
    if (manager.markSuccessAtRevision) {
      await manager.markSuccessAtRevision(freshAccount.uuid, expectedRateLimitRevision);
    } else {
      await manager.markSuccess(freshAccount.uuid);
    }
    await manager.refresh();

    console.log(`\n✅ Reset credit redeemed for ${getAccountLabel(freshAccount)}.`);
    console.log(`   Credit: ${redeemResult.credit?.id ?? credit.id}`);
    if (redeemResult.code) console.log(`   Code: ${redeemResult.code}`);
    if (redeemResult.windowsReset !== undefined) console.log(`   Windows reset: ${redeemResult.windowsReset}`);
    if (redeemResult.credit?.redeemedAt) console.log(`   Redeemed: ${formatResetCreditDate(redeemResult.credit.redeemedAt)}`);
    console.log("");

    await showResetCreditToast(client, "success", `${getAccountLabel(freshAccount)} reset credit redeemed`);
    await refreshAndPrintQuotaAfterReset(manager, freshAccount.uuid, chatgptAccountId);
  } catch (error) {
    const message = error instanceof CodexRateLimitResetError
      ? `${errorMessage(error)} (HTTP ${error.status})`
      : errorMessage(error, "Unknown error");
    console.log(`\n❌ Reset credit redemption failed for ${getAccountLabel(freshAccount)}: ${message}\n`);
    await showResetCreditToast(client, "error", `${getAccountLabel(freshAccount)} reset credit redemption failed`);
  }
}

function printResetCreditStatus(
  account: ManagedAccount,
  credits: CodexRateLimitResetCredit[],
  availableCount: number,
): void {
  const label = getAccountLabel(account);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`  Reset credits: ${label}`);
  if (account.email) {
    console.log(`  📧 ${account.email}`);
  }
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`  Available: ${availableCount}`);

  if (credits.length === 0) {
    console.log("  No reset credits returned by the backend.\n");
    return;
  }

  for (const credit of credits) {
    const status = credit.status ?? "unknown";
    const statusBadge = isAvailableResetCredit(credit) ? "available" : status;
    const title = credit.title ?? credit.id;
    console.log(`  • ${title} (${statusBadge})`);
    if (credit.expiresAt) console.log(`    expires: ${formatResetCreditDate(credit.expiresAt)}`);
    if (credit.redeemedAt) console.log(`    redeemed: ${formatResetCreditDate(credit.redeemedAt)}`);
  }
  console.log("");
}

function isAvailableResetCredit(credit: CodexRateLimitResetCredit): boolean {
  return credit.status?.toLowerCase() === "available";
}

export function needsResetCreditAccountIdRefresh(
  account: Pick<ManagedAccount, "accountId" | "accessToken">,
): boolean {
  if (account.accountId) return false;
  if (!account.accessToken) return true;
  return !extractAccountId({ access_token: account.accessToken });
}

function formatResetCreditDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

async function refreshAndPrintQuotaAfterReset(
  manager: AccountManager,
  accountUuid: string,
  chatgptAccountId: string,
): Promise<void> {
  const account = manager.getAccounts().find((candidate) => candidate.uuid === accountUuid);
  if (!account?.accessToken || !account.uuid) return;

  const usageObservedAt = Date.now();
  const expectedRateLimitRevision = captureRateLimitRevision(account);
  const usageResult = await fetchUsage(account.accessToken, chatgptAccountId);
  if (!usageResult.ok) {
    console.log(`⚠️  Reset was redeemed, but quota refresh failed: ${usageResult.reason}\n`);
    return;
  }

  if (manager.applyUsageCacheAtRevision) {
    await manager.applyUsageCacheAtRevision(account.uuid, usageResult.data, {
      observedAt: usageObservedAt,
      expectedRateLimitRevision,
    });
  } else {
    await manager.applyUsageCache(account.uuid, usageResult.data, {
      observedAt: usageObservedAt,
      expectedRateLimitObservedAt: expectedRateLimitRevision,
    });
  }

  const profileResult = fetchProfile(account.accessToken);
  let email = account.email;
  let planTier = account.planTier ?? "";

  if (profileResult.ok) {
    email = profileResult.data.email ?? email;
    planTier = profileResult.data.planTier;
  }

  if ((!planTier || planTier === "free") && usageResult.planType) {
    planTier = derivePlanTier(usageResult.planType);
  }

  await manager.applyProfileCache(account.uuid, { email, planTier });
  printQuotaReport({ ...account, email, planTier, cachedUsage: usageResult.data }, usageResult.data);
}

async function showResetCreditToast(
  client: PluginClient | undefined,
  variant: "info" | "warning" | "success" | "error",
  message: string,
): Promise<void> {
  if (!client) return;
  await showPluginToast(client, message, variant);
}

async function handleLoadBalancing(): Promise<void> {
  const current = getConfig().account_selection_strategy;
  const selected = await showStrategySelect(current);

  if (!selected || selected === current) return;

  await updateConfigField("account_selection_strategy", selected);
  console.log(`\nLoad balancing strategy changed: ${current} → ${selected}\n`);
}

type ManageActionResult =
  | { triggerOAuth: false }
  | { triggerOAuth: true; account: ManagedAccount };

async function handleManageAction(
  manager: AccountManager,
  action: string,
  account?: ManagedAccount,
  client?: PluginClient,
): Promise<ManageActionResult> {
  if (!account) return { triggerOAuth: false };

  const label = getAccountLabel(account);

  switch (action) {
    case "toggle":
      if (!account.uuid) break;
      await manager.toggleEnabled(account.uuid);
      await manager.refresh();
      {
        const updated = manager.getAccounts().find((candidate) => candidate.uuid === account.uuid);
        console.log(`\n${label} ${updated?.enabled ? "enabled" : "disabled"}.\n`);
      }
      break;

    case "delete":
      if (!account.uuid) break;
      {
        const removed = await manager.removeAccount(account.index);
        console.log(removed ? "\nAccount deleted.\n" : "\nFailed to delete account.\n");
      }
      break;

    case "retry-auth": {
      if (!account.uuid) break;
      const effectiveClient = client ?? createMinimalClient();
      console.log(`\nRetrying authentication for ${label}...\n`);
      const result = await manager.retryAuth(account.uuid, effectiveClient);

      if (result.ok) {
        console.log(`✅ ${label} re-authenticated successfully.\n`);
      } else {
        console.log("Token refresh failed — starting OAuth flow...\n");
        return { triggerOAuth: true, account };
      }
      break;
    }

    case "reset-credit":
      await handleResetCreditForAccount(manager, account, client);
      break;
  }

  return { triggerOAuth: false };
}
