import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { getErrorCode, getConfigDir } from "./utils";
import { getJsonErrorPosition } from "./parse-error";
import { LockAcquisitionError } from "./file-lock";
import { errorMessage } from "./redact";

const CLAIMS_FILENAME = "multiauth-claims.json";
const CLAIM_EXPIRY_MS = 60_000;
const CLAIM_LOCK_STALE_MS = 15_000;

export type ClaimsMap = Record<string, { pid: number; at: number }>;

export interface ClaimsManager {
  readClaims(): Promise<ClaimsMap>;
  writeClaim(accountId: string): Promise<void>;
  releaseClaim(accountId: string): Promise<void>;
  isClaimedByOther(claims: ClaimsMap, accountId: string | undefined): boolean;
}

export type ClaimsReadErrorReason = "unreadable" | "parse";

/**
 * Typed failure raised when the claims file exists but cannot be loaded.
 *
 * B-W7-59: a claim read that fails (EACCES and every other fs error) or a
 * file that holds no valid claims object used to resolve as "no claims" -
 * the double-booking class: this process believes it can claim an account
 * another process holds a live claim on. Only a MISSING file (ENOENT)
 * reads as "no claims"; every other read failure rejects with this error.
 */
export class ClaimsReadError extends Error {
  readonly path: string;
  readonly reason: ClaimsReadErrorReason;
  readonly code?: string;

  constructor(
    path: string,
    reason: ClaimsReadErrorReason,
    options?: { cause?: unknown; code?: string },
  ) {
    const detail = reason === "unreadable"
      ? `the file could not be read (${options?.code ?? "unknown fs error"})`
      : "the file is not a valid claims object";
    super(
      `The cross-process claims file could not be loaded (${detail}): ${path}. `
        + "Claims count as absent ONLY when the file does not exist; an unreadable or corrupt claims file fails typed "
        + "because assuming \"no claims\" while another process holds a live claim enables double-booking. "
        + "Remediation: repair the file's permissions or content; deleting it is safe (claims self-expire and dead "
        + "owners are ignored) but forfeits this process's knowledge of other processes' live claims.",
      options,
    );
    this.name = "ClaimsReadError";
    this.path = path;
    this.reason = reason;
    this.code = options?.code;
    Object.setPrototypeOf(this, ClaimsReadError.prototype);
  }
}

export function isClaimsReadError(error: unknown): error is ClaimsReadError {
  if (error instanceof ClaimsReadError) return true;
  if (!(error instanceof Error)) return false;

  const candidate = error as Error & Partial<ClaimsReadError>;
  return candidate.name === "ClaimsReadError"
    && typeof candidate.path === "string"
    && (candidate.reason === "unreadable" || candidate.reason === "parse");
}

function getClaimsPath(filename: string): string {
  return join(getConfigDir(), filename);
}

function isClaimShape(value: unknown): value is { pid: number; at: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const claim = value as Record<string, unknown>;
  return (
    typeof claim.pid === "number"
    && Number.isInteger(claim.pid)
    && claim.pid > 0
    && typeof claim.at === "number"
    && Number.isFinite(claim.at)
  );
}

function parseClaims(path: string, raw: string): ClaimsMap {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // Fragment-free doctrine (B-W7-59): the position figure only - the
    // raw parser message embeds a content snippet, never surfaced.
    throw new ClaimsReadError(path, "parse", {
      cause: new Error(`JSON parse failed at position ${getJsonErrorPosition(error)}`),
    });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ClaimsReadError(path, "parse");
  }

  const claims: ClaimsMap = {};
  for (const [accountId, claim] of Object.entries(parsed)) {
    if (isClaimShape(claim)) {
      claims[accountId] = claim;
    }
  }

  return claims;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cleanClaims(
  claims: ClaimsMap,
  now: number,
): { cleaned: ClaimsMap; changed: boolean } {
  const cleaned: ClaimsMap = {};
  let changed = false;

  for (const [accountId, claim] of Object.entries(claims)) {
    const expiredByTime = now - claim.at > CLAIM_EXPIRY_MS;
    const zombieClaim = !isProcessAlive(claim.pid);
    if (expiredByTime || zombieClaim) {
      changed = true;
      continue;
    }

    cleaned[accountId] = claim;
  }

  return { cleaned, changed };
}

async function writeClaimsFile(path: string, claims: ClaimsMap): Promise<void> {
  const tempPath = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await fs.mkdir(dirname(path), { recursive: true });

  try {
    await fs.writeFile(tempPath, JSON.stringify(claims, null, 2), { encoding: "utf-8", mode: 0o600 });
    await fs.rename(tempPath, path);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

async function readClaimsFile(path: string): Promise<ClaimsMap> {
  let data: string;
  try {
    data = await fs.readFile(path, "utf-8");
  } catch (error) {
    // Fail typed (B-W7-59): only a MISSING file reads as "no claims";
    // every other read failure (EACCES, EISDIR, ...) rejects - treating
    // it as no-claims is the double-booking class.
    const code = getErrorCode(error);
    if (code === "ENOENT") return {};
    throw new ClaimsReadError(path, "unreadable", { cause: error, code });
  }
  return parseClaims(path, data);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fail typed (B-W7-73): the stale-lock break used to swallow stat/rm
// failures in one catch, so an uninspectable or unremovable stale lock
// spun the acquire loop forever with zero indication - writeClaim hung
// while the true cause stayed invisible. The lock is inspected, then
// broken if stale; benign races (the lock vanishing mid-inspection,
// another owner re-locking mid-removal) still retry quietly - everything
// else surfaces typed (the landed LockAcquisitionError).
async function breakStaleClaimsLock(targetPath: string, lockPath: string): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(lockPath);
  } catch (error) {
    // The lock was released between the EEXIST mkdir and this stat - the
    // caller's next iteration re-races mkdir; anything else is real.
    if (getErrorCode(error) === "ENOENT") return;
    throw new LockAcquisitionError(targetPath, lockPath, { cause: error });
  }
  if (Date.now() - stat.mtimeMs <= CLAIM_LOCK_STALE_MS) return;

  try {
    await fs.rm(lockPath, { recursive: true, force: true });
  } catch (error) {
    // Another owner released (ENOENT) or re-locked (EEXIST/ENOTEMPTY)
    // while we raced the removal - the next iteration re-races mkdir.
    const code = getErrorCode(error);
    if (code === "ENOENT" || code === "EEXIST" || code === "ENOTEMPTY") return;
    throw new LockAcquisitionError(targetPath, lockPath, { cause: error });
  }
}

async function acquireClaimsLock(path: string): Promise<() => Promise<void>> {
  const lockPath = `${path}.lock`;

  await fs.mkdir(dirname(path), { recursive: true });

  for (;;) {
    try {
      await fs.mkdir(lockPath, { mode: 0o700 });
      return async () => {
        try {
          await fs.rm(lockPath, { recursive: true, force: true });
        } catch {
        }
      };
    } catch (error) {
      const code = getErrorCode(error);
      if (code !== "EEXIST") throw error;

      await breakStaleClaimsLock(path, lockPath);

      await sleep(10 + Math.floor(Math.random() * 20));
    }
  }
}

async function withClaimsLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const release = await acquireClaimsLock(path);
  try {
    return await fn();
  } finally {
    await release();
  }
}

export function createClaimsManager(filename: string = CLAIMS_FILENAME): ClaimsManager {
  async function readClaims(): Promise<ClaimsMap> {
    const claimsPath = getClaimsPath(filename);
    // Fail typed (B-W7-59): readClaimsFile's typed failure propagates -
    // the outer catch that used to swallow it into "no claims" is gone.
    const parsed = await readClaimsFile(claimsPath);
    const now = Date.now();
    const { cleaned, changed } = cleanClaims(parsed, now);

    if (changed) {
      try {
        await withClaimsLock(claimsPath, async () => {
          const current = await readClaimsFile(claimsPath);
          const latest = cleanClaims(current, Date.now());
          if (latest.changed) {
            await writeClaimsFile(claimsPath, latest.cleaned);
          }
        });
      } catch (error) {
        // Loud (B-W7-59 adjacent): the claims were read successfully, so
        // the read succeeds - but the opportunistic cleanup rewrite is
        // never silently dropped.
        console.error(
          `[multi-account-core] claims cleanup rewrite failed for ${claimsPath}; the claims were read but expired entries remain on disk: ${errorMessage(error)}`,
        );
      }
    }

    return cleaned;
  }

  async function writeClaim(accountId: string): Promise<void> {
    const claimsPath = getClaimsPath(filename);
    // Fail typed (B-W7-24): a failed claim write must reject - resolving
    // as-if-held lets two processes take the same account.
    await withClaimsLock(claimsPath, async () => {
      const now = Date.now();
      const claims = await readClaimsFile(claimsPath);
      const { cleaned } = cleanClaims(claims, now);

      cleaned[accountId] = { pid: process.pid, at: now };

      await writeClaimsFile(claimsPath, cleaned);
    });
  }

  async function releaseClaim(accountId: string): Promise<void> {
    const claimsPath = getClaimsPath(filename);
    try {
      await withClaimsLock(claimsPath, async () => {
        const now = Date.now();
        const claims = await readClaimsFile(claimsPath);
        const { cleaned } = cleanClaims(claims, now);

        const currentClaim = cleaned[accountId];
        if (!currentClaim || currentClaim.pid !== process.pid) {
          return;
        }

        delete cleaned[accountId];

        await writeClaimsFile(claimsPath, cleaned);
      });
    } catch {
    }
  }

  function isClaimedByOther(
    claims: ClaimsMap,
    accountId: string | undefined,
  ): boolean {
    if (!accountId) return false;
    const claim = claims[accountId];
    if (!claim) return false;
    if (Date.now() - claim.at > CLAIM_EXPIRY_MS) return false;
    if (!isProcessAlive(claim.pid)) return false;
    return claim.pid !== process.pid;
  }

  return {
    readClaims,
    writeClaim,
    releaseClaim,
    isClaimedByOther,
  };
}

const defaultClaimsManager = createClaimsManager();

export function readClaims(): Promise<ClaimsMap> {
  return defaultClaimsManager.readClaims();
}

export function writeClaim(accountId: string): Promise<void> {
  return defaultClaimsManager.writeClaim(accountId);
}

export function releaseClaim(accountId: string): Promise<void> {
  return defaultClaimsManager.releaseClaim(accountId);
}

export function isClaimedByOther(
  claims: ClaimsMap,
  accountId: string | undefined,
): boolean {
  return defaultClaimsManager.isClaimedByOther(claims, accountId);
}
