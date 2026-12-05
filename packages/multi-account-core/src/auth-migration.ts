import { promises as fs } from "node:fs";
import { join } from "node:path";
import { getErrorCode, getConfigDir } from "./utils";
import { getJsonErrorPosition } from "./parse-error";
import type { AccountStore } from "./account-store";

const AUTH_JSON_FILENAME = "auth.json";

interface AuthJsonCredential {
  type: string;
  refresh: string;
  access?: string;
  expires?: number;
}

export type AuthMigrationReadErrorReason = "unreadable" | "corrupt";

/**
 * Typed failure (B-W7-70): the auth.json credential source could not be
 * loaded for first-use migration.
 *
 * A corrupt or unreadable auth.json used to read as "nothing to migrate" -
 * the caller saw `false` and the user's real credential stayed stranded in
 * the file with zero signal. Only a MISSING auth.json (ENOENT) reads as
 * "nothing to migrate"; every other read failure and every corrupt shape
 * rejects with this error.
 */
export class AuthMigrationReadError extends Error {
  readonly path: string;
  readonly reason: AuthMigrationReadErrorReason;
  readonly code?: string;

  constructor(
    path: string,
    reason: AuthMigrationReadErrorReason,
    options?: { cause?: unknown; code?: string },
  ) {
    const detail = reason === "unreadable"
      ? `the file could not be read (${options?.code ?? "unknown fs error"})`
      : "the file is not a valid auth.json object";
    super(
      `The OpenCode auth.json could not be loaded for migration (${detail}): ${path}. `
        + "Migration reads the file as \"nothing to migrate\" ONLY when it does not exist; an unreadable or "
        + "corrupt auth.json fails typed because reporting \"nothing to migrate\" strands the real credential "
        + "the file holds. Remediation: repair the file's JSON or its permissions; do not delete it - it is "
        + "the credential source this migration imports from.",
      options,
    );
    this.name = "AuthMigrationReadError";
    this.path = path;
    this.reason = reason;
    this.code = options?.code;
    Object.setPrototypeOf(this, AuthMigrationReadError.prototype);
  }
}

export function isAuthMigrationReadError(error: unknown): error is AuthMigrationReadError {
  if (error instanceof AuthMigrationReadError) return true;
  if (!(error instanceof Error)) return false;

  const candidate = error as Error & Partial<AuthMigrationReadError>;
  return candidate.name === "AuthMigrationReadError"
    && typeof candidate.path === "string"
    && (candidate.reason === "unreadable" || candidate.reason === "corrupt");
}

function isValidOAuthCredential(value: unknown): value is AuthJsonCredential {
  if (typeof value !== "object" || value === null) return false;

  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === "oauth" &&
    typeof candidate.refresh === "string" &&
    candidate.refresh.length > 0
  );
}

function resolveAuthJsonPath(): string {
  return join(getConfigDir(), AUTH_JSON_FILENAME);
}

async function readAuthJson(): Promise<Record<string, unknown> | null> {
  const authPath = resolveAuthJsonPath();

  let content: string;
  try {
    content = await fs.readFile(authPath, "utf-8");
  } catch (error) {
    // Fail typed (B-W7-70): only a MISSING auth.json reads as "nothing
    // to migrate"; every other read failure (EACCES, EISDIR, ...) rejects -
    // treating it as nothing-to-migrate strands the credentials the file
    // holds, with no signal anywhere.
    const code = getErrorCode(error);
    if (code === "ENOENT") return null;
    throw new AuthMigrationReadError(authPath, "unreadable", { cause: error, code });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    // Fragment-free doctrine: the position figure only - the raw parser
    // message embeds a content snippet, never surfaced.
    throw new AuthMigrationReadError(authPath, "corrupt", {
      cause: new Error(`JSON parse failed at position ${getJsonErrorPosition(error)}`),
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AuthMigrationReadError(authPath, "corrupt");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Imports an existing OAuth credential from OpenCode's auth.json
 * into the multi-account storage on first use.
 *
 * Only runs when storage has zero accounts. Does not modify auth.json.
 *
 * @param providerKey - The key in auth.json ("anthropic" or "openai")
 * @param store - The AccountStore instance to import into
 * @returns true if a credential was imported, false otherwise
 */
export async function migrateFromAuthJson(
  providerKey: string,
  store: AccountStore,
): Promise<boolean> {
  const storage = await store.load();
  const hasExistingAccounts = storage.accounts.length > 0;
  if (hasExistingAccounts) return false;

  const authData = await readAuthJson();
  if (!authData) return false;

  const providerCredential = authData[providerKey];
  if (!isValidOAuthCredential(providerCredential)) return false;

  const now = Date.now();
  const newAccount = {
    uuid: crypto.randomUUID(),
    refreshToken: providerCredential.refresh,
    accessToken: providerCredential.access,
    expiresAt: providerCredential.expires,
    addedAt: now,
    lastUsed: now,
    enabled: true,
    planTier: "",
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
  };

  const inserted = await store.addAccount(newAccount);
  if (!inserted) {
    // Honest outcome (B-W7-68 caller migration): the store no-opped a
    // duplicate insert (a concurrent process imported the same credential
    // first). No import happened - report it and leave the pool, including
    // the active pointer, exactly as the winning writer left it.
    return false;
  }
  await store.setActiveUuid(newAccount.uuid);

  return true;
}
