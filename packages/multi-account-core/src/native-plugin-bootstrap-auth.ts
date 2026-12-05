import { promises as fs } from "node:fs";
import { join } from "node:path";
import { getErrorCode, getConfigDir } from "./utils";
import { getJsonErrorPosition } from "./parse-error";
import type { OAuthCredentials, PluginClient } from "./types";

const AUTH_JSON_FILENAME = "auth.json";

export interface OpenCodeNativeBootstrapAccount {
  uuid?: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  enabled?: boolean;
  isAuthDisabled?: boolean;
}

export interface OpenCodeNativeBootstrapStore {
  load(): Promise<{
    accounts: OpenCodeNativeBootstrapAccount[];
    activeAccountUuid?: string;
  }>;
}

export interface OpenCodeNativeBootstrapAuthOptions {
  client: PluginClient;
  store: OpenCodeNativeBootstrapStore;
  providerId: string;
}

export type BootstrapAuthReadErrorReason = "unreadable" | "corrupt";

/**
 * Typed failure (B-W7-71): the auth.json state could not be read before
 * the bootstrap sync's overwrite decision.
 *
 * A corrupt or unreadable auth.json used to read as "no auth", so the sync
 * treated the file as empty and OVERWROTE the provider entry with the
 * stored account - a misread that destroys on-disk credentials. Only a
 * MISSING auth.json (ENOENT) reads as "no auth"; every other read failure
 * and every corrupt shape rejects with this error before any overwrite.
 */
export class BootstrapAuthReadError extends Error {
  readonly path: string;
  readonly reason: BootstrapAuthReadErrorReason;
  readonly code?: string;

  constructor(
    path: string,
    reason: BootstrapAuthReadErrorReason,
    options?: { cause?: unknown; code?: string },
  ) {
    const detail = reason === "unreadable"
      ? `the file could not be read (${options?.code ?? "unknown fs error"})`
      : "the file is not a valid auth.json object";
    super(
      `The bootstrap sync could not read the current auth.json state (${detail}): ${path}. `
        + "The file reads as \"no auth\" ONLY when it does not exist; an unreadable or corrupt auth.json fails "
        + "typed because sync treats \"no auth\" as a decision to OVERWRITE the file's provider entry with the "
        + "stored account, and a misread destroys on-disk credentials. Remediation: repair auth.json's JSON or "
        + "its permissions; the sync re-runs on the next bootstrap.",
      options,
    );
    this.name = "BootstrapAuthReadError";
    this.path = path;
    this.reason = reason;
    this.code = options?.code;
    Object.setPrototypeOf(this, BootstrapAuthReadError.prototype);
  }
}

export function isBootstrapAuthReadError(error: unknown): error is BootstrapAuthReadError {
  if (error instanceof BootstrapAuthReadError) return true;
  if (!(error instanceof Error)) return false;

  const candidate = error as Error & Partial<BootstrapAuthReadError>;
  return candidate.name === "BootstrapAuthReadError"
    && typeof candidate.path === "string"
    && (candidate.reason === "unreadable" || candidate.reason === "corrupt");
}

function hasCompleteOAuthCredential(
  account: OpenCodeNativeBootstrapAccount,
): account is OpenCodeNativeBootstrapAccount & {
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
} {
  return (
    typeof account.refreshToken === "string"
    && account.refreshToken.length > 0
    && typeof account.accessToken === "string"
    && account.accessToken.length > 0
    && typeof account.expiresAt === "number"
    && Number.isFinite(account.expiresAt)
  );
}

function selectBootstrapAccount(
  accounts: OpenCodeNativeBootstrapAccount[],
  activeAccountUuid?: string,
): (OpenCodeNativeBootstrapAccount & {
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
}) | null {
  const completeAccounts = accounts.filter(hasCompleteOAuthCredential);
  if (completeAccounts.length === 0) {
    return null;
  }

  const activeAccount = activeAccountUuid
    ? completeAccounts.find((account) => account.uuid === activeAccountUuid)
    : undefined;
  if (activeAccount) {
    return activeAccount;
  }

  const firstUsableAccount = completeAccounts.find(
    (account) => account.enabled !== false && account.isAuthDisabled !== true,
  );
  return firstUsableAccount ?? completeAccounts[0]!;
}

async function readCurrentAuth(providerId: string): Promise<OAuthCredentials | null> {
  const authPath = join(getConfigDir(), AUTH_JSON_FILENAME);

  let raw: string;
  try {
    raw = await fs.readFile(authPath, "utf-8");
  } catch (error) {
    // Fail typed (B-W7-71): only a MISSING auth.json reads as "no auth";
    // every other read failure (EACCES, EISDIR, ...) rejects BEFORE the
    // overwrite decision - treating corruption as no-auth overwrites the
    // on-disk credentials with the stored account.
    const code = getErrorCode(error);
    if (code === "ENOENT") return null;
    throw new BootstrapAuthReadError(authPath, "unreadable", { cause: error, code });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // Fragment-free doctrine: the position figure only - the raw parser
    // message embeds a content snippet, never surfaced.
    throw new BootstrapAuthReadError(authPath, "corrupt", {
      cause: new Error(`JSON parse failed at position ${getJsonErrorPosition(error)}`),
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BootstrapAuthReadError(authPath, "corrupt");
  }

  // A well-formed file with no usable entry for THIS provider is the
  // legitimate "no auth" read - the overwrite decision proceeds.
  const providerAuth = (parsed as Record<string, unknown>)[providerId] as Partial<OAuthCredentials> | undefined;
  if (
    providerAuth?.type !== "oauth"
    || typeof providerAuth.refresh !== "string"
    || typeof providerAuth.access !== "string"
    || typeof providerAuth.expires !== "number"
  ) {
    return null;
  }

  return {
    type: "oauth",
    refresh: providerAuth.refresh,
    access: providerAuth.access,
    expires: providerAuth.expires,
  };
}

function shouldSyncBootstrapAuth(currentAuth: OAuthCredentials | null, nextAuth: OAuthCredentials): boolean {
  if (!currentAuth) {
    return true;
  }

  if (
    currentAuth.refresh === nextAuth.refresh
    && currentAuth.access === nextAuth.access
    && currentAuth.expires === nextAuth.expires
  ) {
    return false;
  }

  return currentAuth.expires < nextAuth.expires;
}

export async function syncOpenCodeNativeBootstrapAuth(
  options: OpenCodeNativeBootstrapAuthOptions,
): Promise<boolean> {
  const storage = await options.store.load();
  const bootstrapAccount = selectBootstrapAccount(storage.accounts, storage.activeAccountUuid);
  if (!bootstrapAccount) {
    return false;
  }

  const nextAuth: OAuthCredentials = {
    type: "oauth",
    refresh: bootstrapAccount.refreshToken,
    access: bootstrapAccount.accessToken,
    expires: bootstrapAccount.expiresAt,
  };

  const currentAuth = await readCurrentAuth(options.providerId);
  if (!shouldSyncBootstrapAuth(currentAuth, nextAuth)) {
    return false;
  }

  await options.client.auth.set({
    path: { id: options.providerId },
    body: nextAuth,
  });
  return true;
}

export const __openCodeNativeBootstrapAuthTestUtils = {
  selectBootstrapAccount,
  shouldSyncBootstrapAuth,
};
