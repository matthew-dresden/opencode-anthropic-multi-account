import { AccountManager } from "../accounts/manager";
import { fetchProfile, fetchUsage } from "../usage";
import { isTokenExpired } from "../oauth/token";
import { getConfig, updateConfigField } from "../shared/config";
import { isTTY } from "./menu/ansi";
import { showAuthMenu, showManageAccounts, showStrategySelect, printQuotaReport, printQuotaError } from "./menu/menu";
import { createMinimalClient, getAccountLabel } from "../shared/utils";
import { AccountStore } from "../accounts/store";
import { loginWithOAuth } from "../oauth/anthropic-oauth";
import { createEmptyPoolAuth } from "../v241/empty-auth";
import { randomUUID } from "node:crypto";
import { captureRateLimitRevision, errorMessage } from "opencode-multi-account-core";
import type { ManagedAccount, OAuthCredentials, PluginClient, StoredAccount } from "../shared/types";

type OAuthCallbackResponse =
  | ({ type: "success" } & { refresh: string; access: string; expires: number })
  | { type: "failed" };

export interface OAuthFlowResult {
  url: string;
  instructions: string;
  method: "auto";
  callback(code?: string): Promise<OAuthCallbackResponse>;
  _email?: string;
  _account?: Partial<StoredAccount>;
}

/**
 * Typed partial failure (B-W7-06): the OAuth flow succeeded (a refresh
 * token was minted) but the fallback account-store write failed, so the
 * credential was never persisted. Carries the account identity, the
 * store's sanitized error message, and the remediation; never claims
 * success.
 */
export class PersistFallbackError extends Error {
  readonly accountId?: string;
  readonly email?: string;

  constructor(options: { email?: string; accountId?: string; storeError: unknown }) {
    const storeMessage = options.storeError instanceof Error
      ? options.storeError.message
      : "unknown account-store error";
    super(
      "The account was authenticated but NOT stored"
      + ` (the account-store write failed: ${storeMessage}).`
      + (options.accountId ? ` Account id: ${options.accountId}.` : "")
      + (options.email ? ` Email: ${options.email}.` : "")
      + " The OAuth refresh token was minted but not persisted."
      + " Re-run the login to store the account; repair the store first if it is corrupt.",
      { cause: options.storeError },
    );
    this.name = "PersistFallbackError";
    this.accountId = options.accountId;
    this.email = options.email;
    Object.setPrototypeOf(this, PersistFallbackError.prototype);
  }
}

/**
 * Typed failure (B-W7-150): the OAuth flow minted a refresh token, but the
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

function makeFailedFlowResult(message: string): OAuthFlowResult {
  return {
    url: "",
    instructions: message,
    method: "auto",
    callback: async () => ({ type: "failed" }),
  };
}

function toOAuthCredentials(result: OAuthCallbackResponse & { type: "success" }): OAuthCredentials {
  return { type: "oauth", refresh: result.refresh, access: result.access, expires: result.expires };
}

function asOAuthCallbackResponse(account: Partial<StoredAccount>): OAuthCallbackResponse {
  if (!account.refreshToken || !account.accessToken || typeof account.expiresAt !== "number") {
    return { type: "failed" };
  }

  return {
    type: "success",
    refresh: account.refreshToken,
    access: account.accessToken,
    expires: account.expiresAt,
  };
}

function extractAccountMetadata(account: Partial<StoredAccount> | undefined): Partial<StoredAccount> | undefined {
  if (!account) return undefined;

  return {
    accountId: account.accountId,
    accountUuid: account.accountUuid,
    deviceId: account.deviceId,
    email: account.email,
    planTier: account.planTier,
  };
}

async function startOAuthFlow(): Promise<OAuthFlowResult> {
  try {
    const completedAccount = await loginWithOAuth({
      onAuth: (info) => {
        const instruction = info.instructions ?? "Complete authorization in your browser.";
        const urlLine = info.url ? `\nAuth URL (manual fallback): ${info.url}` : "";
        console.log(`\n${instruction}${urlLine}\n`);
      },
    });

    const completedResult = asOAuthCallbackResponse(completedAccount);
    const accountEmail = completedAccount.email;

    return {
      url: "",
      instructions: "",
      method: "auto",
      callback: async () => completedResult,
      _email: accountEmail,
      _account: completedAccount,
    };
  } catch (error) {
    // Fail loud (B-W7-56): the bare catch replaced the real OAuth failure
    // with the generic message, so a probe-gate refusal or a token-endpoint
    // outage looked identical to any other failure. The actual cause now
    // rides on the failed flow result, sanitized of credential-shaped
    // fragments (the flow result is operator-facing text, never a token).
    const detail = errorMessage(error);
    return makeFailedFlowResult(`Failed to start OAuth flow: ${detail}`);
  }
}

export function wrapCallbackWithAccountReplace(
  result: OAuthFlowResult,
  manager: AccountManager,
  targetAccount: ManagedAccount,
): OAuthFlowResult {
  const originalCallback = result.callback;
  return {
    ...result,
    callback: async function (code?: string) {
      const callbackResult = await originalCallback(code);

      if (callbackResult.type === "success") {
        const label = getAccountLabel(targetAccount);

        if (!targetAccount.uuid) {
          // Fail loud (B-W7-150): a uuid-less account has no stored record on
          // which to replace credentials. Skipping the replacement and still
          // printing success would lie to the operator, so the flow fails
          // typed, naming the account and the missing identity.
          throw new ReauthIdentityMissingError({
            accountLabel: label,
            accountIndex: targetAccount.index,
          });
        }
        await manager.replaceAccountCredentials(
          targetAccount.uuid,
          toOAuthCredentials(callbackResult),
          extractAccountMetadata(result._account),
        );

        console.log(`\n✅ ${label} re-authenticated successfully.\n`);
      }

      return callbackResult;
    },
  };
}

function wrapCallbackWithManagerSync(
  result: OAuthFlowResult & { _email?: string; _account?: Partial<StoredAccount> },
  manager: AccountManager | null,
): OAuthFlowResult {
  const originalCallback = result.callback;
  const email = result._email;
  return {
    ...result,
    callback: async function (code?: string) {
      const callbackResult = await originalCallback(code);

      if (callbackResult.type === "success") {
        const auth = toOAuthCredentials(callbackResult);
        const metadata = extractAccountMetadata(result._account);

        if (manager) {
          // Typed outcome (B-W7-68 caller migration): the count-comparison
          // probe is gone - the added/duplicate discrimination comes from
          // the typed result, never from a cache-derived count delta.
          const outcome = await manager.addAccount(auth, email, metadata);
          const totalAccounts = manager.getAccounts().length;

          if (outcome.added) {
            console.log(`\n✅ Account added to multi-auth pool (${totalAccounts} total).\n`);
          } else if (outcome.reason === "credentials-replaced") {
            console.log(`\n🔄 Credentials updated for an existing account in multi-auth pool (${totalAccounts} total).\n`);
          } else {
            console.log(`\nℹ️  Account already exists in multi-auth pool (${totalAccounts} total).\n`);
          }
        } else {
          // Partial failure (B-W7-06): the token was minted but the store
          // write failed. The typed failure propagates to the operator and
          // the success print fires only after the write succeeds - the
          // same contract as the manager path, where an addAccount error
          // propagates out of the callback.
          const outcome = await persistFallback(auth, email, metadata);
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

/**
 * The fallback persist's outcome (B-W7-06): the caller must check it so the
 * "Account saved" print never follows a failed store write - and, since the
 * B-W7-68 caller migration, never follows a concurrent-duplicate no-op
 * either: the store's honest boolean drives both.
 */
type PersistFallbackOutcome =
  | { persisted: true }
  | { persisted: false; duplicate: true }
  | { persisted: false; failure: PersistFallbackError };

async function persistFallback(
  auth: OAuthCredentials,
  email?: string,
  metadata?: Partial<StoredAccount>,
): Promise<PersistFallbackOutcome> {
  try {
    const store = new AccountStore();
    const now = Date.now();
    const account: StoredAccount = {
      uuid: randomUUID(),
      email,
      refreshToken: auth.refresh,
      accessToken: auth.access,
      expiresAt: auth.expires,
      addedAt: now,
      lastUsed: now,
      enabled: true,
      planTier: "",
      consecutiveAuthFailures: 0,
      isAuthDisabled: false,
      accountId: metadata?.accountId,
      accountUuid: metadata?.accountUuid,
      deviceId: metadata?.deviceId,
    };
    if (metadata?.planTier !== undefined) account.planTier = metadata.planTier;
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
      failure: new PersistFallbackError({
        email,
        accountId: metadata?.accountId,
        storeError: error,
      }),
    };
  }
  return { persisted: true };
}

export async function handleAuthorize(
  manager: AccountManager | null,
  inputs?: Record<string, string>,
  client?: PluginClient,
): Promise<OAuthFlowResult> {
  if (!inputs || !isTTY()) {
    return wrapCallbackWithManagerSync(await startOAuthFlow(), manager);
  }

  const effectiveManager = manager ?? await loadManagerFromDisk(client);
  if (!effectiveManager || effectiveManager.getAccounts().length === 0) {
    return wrapCallbackWithManagerSync(await startOAuthFlow(), manager);
  }

  return runAccountManagementMenu(effectiveManager, client);
}

async function loadManagerFromDisk(client?: PluginClient): Promise<AccountManager | null> {
  const store = new AccountStore();
  const stored = await store.load();
  if (stored.accounts.length === 0) return null;
  // The shared empty-pool-auth builder (AzDO 2940): the plugin's pool-auth
  // seed now has one literal in this package (the builder, carrying the plugin
  // methodID) instead of a hand-rolled copy here.
  return AccountManager.create(store, createEmptyPoolAuth(), client);
}

async function runAccountManagementMenu(
  manager: AccountManager,
  client?: PluginClient,
): Promise<OAuthFlowResult> {
  while (true) {
    const allAccounts = manager.getAccounts();
    const menuAction = await showAuthMenu(allAccounts);

    switch (menuAction.type) {
      case "add":
        return wrapCallbackWithManagerSync(await startOAuthFlow(), manager);

      case "check-quotas":
        await handleCheckQuotas(manager, client);
        continue;

      case "manage": {
        const result = await showManageAccounts(allAccounts);
        if (result.action === "back" || result.action === "cancel") continue;
        const manageResult = await handleManageAction(manager, result.action, result.account, client);
        if (manageResult.triggerOAuth) {
          return wrapCallbackWithAccountReplace(await startOAuthFlow(), manager, manageResult.account);
        }
        continue;
      }

      case "load-balancing":
        await handleLoadBalancing();
        continue;

      case "delete-all":
        await manager.clearAllAccounts();
        console.log("\nAll accounts deleted.\n");
        return wrapCallbackWithManagerSync(await startOAuthFlow(), manager);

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
    await checkAccountQuota(manager, account, effectiveClient);
  }
}

async function checkAccountQuota(
  manager: AccountManager,
  account: ManagedAccount,
  client: PluginClient,
): Promise<void> {
  if (account.isAuthDisabled || !account.accessToken || isTokenExpired(account)) {
    if (!account.uuid) {
      printQuotaError(account, "Missing account UUID");
      return;
    }

    const refreshResult = await manager.ensureValidToken(account.uuid, client);
    if (!refreshResult.ok) {
      await manager.markAuthFailure(account.uuid, refreshResult, account);
      await manager.refresh();

      const updatedAccount = manager.getAccounts().find((candidate) => candidate.uuid === account.uuid);
      if (!updatedAccount) {
        printQuotaError(account, refreshResult.permanent
          ? "Refresh failed permanently; account removed"
          : "Failed to refresh token");
        return;
      }

      printQuotaError(updatedAccount, updatedAccount.isAuthDisabled
        ? `${updatedAccount.authDisabledReason ?? "Auth disabled"} (refresh failed)`
        : "Failed to refresh token");
      return;
    }

    await manager.refresh();
  }

  const freshAccounts = manager.getAccounts();
  const freshAccount = freshAccounts.find((candidate) => candidate.uuid === account.uuid);

  if (!freshAccount?.accessToken) {
    printQuotaError(account, "No access token available");
    return;
  }

  const usageObservedAt = Date.now();
  const expectedRateLimitRevision = captureRateLimitRevision(freshAccount);
  const usageResult = await fetchUsage(freshAccount.accessToken);
  if (!usageResult.ok) {
    printQuotaError(freshAccount, `Failed to fetch usage: ${usageResult.reason}`);
    return;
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

  let reportAccount = freshAccount;
  const profileResult = await fetchProfile(freshAccount.accessToken);
  if (profileResult.ok) {
    if (freshAccount.uuid) {
      await manager.applyProfileCache(freshAccount.uuid, profileResult.data);
    }
    reportAccount = {
      ...freshAccount,
      email: profileResult.data.email ?? freshAccount.email,
      planTier: profileResult.data.planTier,
    };
  }

  printQuotaReport(reportAccount, usageResult.data);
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
  }

  return { triggerOAuth: false };
}
