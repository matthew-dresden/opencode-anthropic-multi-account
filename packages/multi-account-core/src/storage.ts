import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as v from "valibot";
import { ACCOUNTS_FILENAME } from "./constants";
import { AccountStorageSchema } from "./types";
import { getConfigDir, getErrorCode } from "./utils";
// The shared tail-anchored parse-position extraction (a dependency-free
// leaf; importing ./utils here is fine, but nothing in this module's chain
// may close a cycle back through ./config).
import { getJsonErrorPosition } from "./parse-error";
import { assertPoolKeyMaterial, errorMessage, KeyMaterialError, type KeyMaterialEntry } from "./redact";
import type { AccountStorage, StoredAccount } from "./types";

function getDefaultStoragePath(): string {
  return join(getConfigDir(), ACCOUNTS_FILENAME);
}

export type CorruptStorageReason = "parse" | "schema" | "unreadable" | "key-material";

function describeCorruptReason(reason: CorruptStorageReason): string {
  if (reason === "parse") return "the file is not valid JSON";
  if (reason === "schema") return "the file does not match the accounts storage schema";
  if (reason === "key-material") return "an entry holds malformed key material";
  return "the file could not be read";
}

/**
 * Typed failure raised when an accounts file exists but cannot be loaded.
 *
 * Covers the corrupt class (unparseable JSON: "parse"; schema-invalid
 * content: "schema"), the unreadable class (filesystem read errors:
 * "unreadable") and the refused-key class ("key-material": an access or
 * refresh token with a control character, whitespace, a non-ASCII character
 * or an excessive length; the WHOLE store is refused, no entry is dropped,
 * and the message carries the zero-based entry index, the field and the
 * reason class, and no key text). The store FAILS CLOSED: callers receive this error instead
 * of empty storage, and no load or save path ever overwrites a corrupt
 * file (only the explicit delete-all/clear command rewrites the store,
 * after its own read-first guard). Remediation: restore from backup or
 * repair the file; the store never overwrites a corrupt file with empty
 * storage.
 */
export class CorruptStorageError extends Error {
  readonly path: string;
  readonly reason: CorruptStorageReason;
  /** Set when the pre-failure backup was requested but could not be written (B-W7-61). */
  readonly backupFailure?: string;

  constructor(
    path: string,
    reason: CorruptStorageReason,
    options?: { cause?: unknown; backupFailure?: string; detail?: string },
  ) {
    // Loud (B-W7-61): a failed backup loses the ONLY recovery evidence -
    // the typed failure names it; the silent catch is gone.
    const backupNote = options?.backupFailure
      ? ` The pre-failure backup could NOT be written (${options.backupFailure}): the original bytes remain in place at this path - copy the file manually before any repair and never delete it.`
      : "";
    const detailNote = options?.detail ? ` ${options.detail}.` : "";
    super(
      `The accounts store is corrupt and was not loaded (${describeCorruptReason(reason)}): ${path}.${detailNote} `
        + "The store is not loadable; restore from backup or repair the file before writing. "
        + "The store never overwrites a corrupt file with empty storage."
        + backupNote,
      options,
    );
    this.name = "CorruptStorageError";
    this.path = path;
    this.reason = reason;
    this.backupFailure = options?.backupFailure;
    Object.setPrototypeOf(this, CorruptStorageError.prototype);
  }
}

export function isCorruptStorageError(error: unknown): error is CorruptStorageError {
  if (error instanceof CorruptStorageError) return true;
  if (!(error instanceof Error)) return false;

  const candidate = error as Error & Partial<CorruptStorageError>;
  return candidate.name === "CorruptStorageError"
    && typeof candidate.path === "string"
    && (candidate.reason === "parse"
      || candidate.reason === "schema"
      || candidate.reason === "unreadable"
      || candidate.reason === "key-material");
}

async function backupCorruptFile(targetPath: string, content: string): Promise<void> {
  const backupPath = `${targetPath}.corrupt.${Date.now()}.bak`;
  await fs.mkdir(dirname(backupPath), { recursive: true });
  // The backup carries the same credential-bearing bytes as the store:
  // the owner-only mode (0o600 + the explicit chmod, mirroring the
  // store's own writeAtomicText posture) - never the 0o644 default.
  const handle = await fs.open(backupPath, "w", 0o600);
  await handle.writeFile(content, "utf-8");
  await handle.close();
  await fs.chmod(backupPath, 0o600);
  // The accumulation bound: a persistently corrupt file minted one
  // timestamped backup per load attempt - unbounded. Keep the newest
  // few; sweep the older (the class's repair window is the operator's,
  // not the machine's).
  const backupDir = dirname(backupPath);
  const base = basename(targetPath);
  const stale = (await fs.readdir(backupDir))
    .filter((name) => name.startsWith(`${base}.corrupt.`) && name.endsWith(".bak"))
    .sort()
    .slice(0, -5);
  for (const name of stale) {
    await fs.rm(join(backupDir, name), { force: true }).catch(() => undefined);
  }
}

/**
 * Best-effort pre-failure backup - but never silent (B-W7-61): a failed
 * backup loses the only recovery evidence, so the failure summary is
 * returned and the typed corruption error names it.
 */
async function backupCorruptContent(
  targetPath: string,
  content: string,
  backupOnCorrupt: boolean,
): Promise<string | undefined> {
  if (!backupOnCorrupt) return undefined;
  try {
    await backupCorruptFile(targetPath, content);
    return undefined;
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${errorMessage(error)}` : errorMessage(error);
  }
}

const TOKEN_FIELDS = ["accessToken", "refreshToken"] as const;

/** The token entries of an accounts payload, positioned by zero-based account index. */
export function* accountKeyEntries(parsed: unknown): Generator<KeyMaterialEntry> {
  const accounts = typeof parsed === "object" && parsed !== null ? (parsed as { accounts?: unknown }).accounts : undefined;
  if (!Array.isArray(accounts)) return;
  for (const [index, account] of accounts.entries()) {
    if (typeof account !== "object" || account === null) continue;
    for (const field of TOKEN_FIELDS) {
      yield { index, field, value: (account as Record<string, unknown>)[field] };
    }
  }
}

function refuseMalformedKeyMaterial(path: string, parsed: unknown): void {
  try {
    assertPoolKeyMaterial(path, accountKeyEntries(parsed));
  } catch (error) {
    if (!(error instanceof KeyMaterialError)) throw error;
    throw new CorruptStorageError(path, "key-material", { cause: error, detail: errorMessage(error) });
  }
}

/**
 * Reads the accounts file at targetPath.
 *
 * Returns null ONLY when the file does not exist (ENOENT), which is safe to
 * initialize as empty. When the file exists but cannot be loaded, this
 * throws CorruptStorageError ("parse" for unparseable JSON, "schema" for
 * schema-invalid content, "unreadable" for filesystem read errors,
 * "key-material" for an entry whose access or refresh token is malformed):
 * callers must fail closed and must never replace the file with empty storage.
 *
 * @param backupOnCorrupt When true, a readable file that fails to parse or
 * fails the schema is backed up to `<targetPath>.corrupt.<timestamp>.bak` BEFORE the
 * typed failure is raised, so the original bytes survive for manual repair;
 * the original file itself is never modified. The flag applies to the parse
 * and schema classes only: an unreadable file cannot be backed up (its bytes
 * cannot be read), and a "key-material" refusal writes no backup (the
 * refused file stays in place and a copy would only duplicate the malformed
 * credential). Default false.
 */
export async function readStorageFromDisk(
  targetPath: string,
  backupOnCorrupt = false,
): Promise<AccountStorage | null> {
  let content: string;
  try {
    content = await fs.readFile(targetPath, "utf-8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return null;
    }
    throw new CorruptStorageError(targetPath, "unreadable", { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const backupFailure = await backupCorruptContent(targetPath, content, backupOnCorrupt);
    // The raw parse error is NOT attached as cause: V8's message embeds
    // a ~26-char snippet of file content at the failure position - a
    // credential fragment if the corruption sits inside a token value.
    // The sanitized position (the message's position figure only).
    throw new CorruptStorageError(targetPath, "parse", {
      cause: new Error(`JSON parse failed at position ${getJsonErrorPosition(error)}`),
      backupFailure,
    });
  }

  // Before schema validation, so a rejected key is registered (subject to the
  // registry bound) and scrubbed too. No backup is written for this class: the
  // refused file stays in place untouched, and a copy would only duplicate the
  // malformed credential.
  refuseMalformedKeyMaterial(targetPath, parsed);

  const validation = v.safeParse(AccountStorageSchema, parsed);
  if (!validation.success) {
    const backupFailure = await backupCorruptContent(targetPath, content, backupOnCorrupt);
    throw new CorruptStorageError(targetPath, "schema", { backupFailure });
  }

  return validation.output;
}

export function deduplicateAccounts(accounts: StoredAccount[]): StoredAccount[] {
  const deduplicated: StoredAccount[] = [];
  const indexByUuid = new Map<string, number>();

  for (const account of accounts) {
    if (!account.uuid) {
      deduplicated.push(account);
      continue;
    }

    const existingIndex = indexByUuid.get(account.uuid);
    if (existingIndex === undefined) {
      indexByUuid.set(account.uuid, deduplicated.length);
      deduplicated.push(account);
      continue;
    }

    const existingAccount = deduplicated[existingIndex];
    if (!existingAccount || account.lastUsed >= existingAccount.lastUsed) {
      deduplicated[existingIndex] = account;
    }
  }

  return deduplicated;
}

/**
 * Loads the accounts file. Returns null only when the file does not exist
 * (ENOENT); a corrupt or unreadable file throws CorruptStorageError so the
 * caller fails closed instead of silently receiving empty storage.
 */
export async function loadAccounts(storagePath?: string): Promise<AccountStorage | null> {
  const effectivePath = storagePath ?? getDefaultStoragePath();
  const storage = await readStorageFromDisk(effectivePath, true);
  if (!storage) {
    return null;
  }

  return {
    ...storage,
    accounts: deduplicateAccounts(storage.accounts || []),
  };
}
