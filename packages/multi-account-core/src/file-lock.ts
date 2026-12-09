import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { getErrorCode } from "./utils";
import { errorMessage } from "./redact";

const DEFAULT_STALE_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 50;
const DEFAULT_MAX_RETRIES = 10;
const OWNER_PREFIX = "owner-";
// Removal outcomes that mean "another owner re-locked (or the lock
// vanished) while we raced it" - the caller's next attempt re-races
// mkdir. Everything else is a real failure and surfaces typed.
const BENIGN_REMOVAL_CODES = new Set(["ENOENT", "ENOTEMPTY", "EEXIST"]);

function describeLockCause(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${error.name} (${code})` : (errorMessage(error) || error.name);
  }
  return errorMessage(error);
}

/**
 * Typed failure (B-W7-63): the existing lock could not be inspected or
 * cleared, so acquisition cannot proceed - the generic "Failed to
 * acquire lock" after N silent retries hid the true cause.
 */
export class LockAcquisitionError extends Error {
  readonly targetPath: string;
  readonly lockPath: string;

  constructor(targetPath: string, lockPath: string, options?: { cause?: unknown }) {
    super(
      `The lock for ${targetPath} could not be acquired: the existing lock at ${lockPath} `
        + `could not be inspected or cleared (${describeLockCause(options?.cause)}). `
        + "Waiting cannot help while the stale lock is unremovable. "
        + "Remediation: repair the lock directory's permissions or remove the stale lock manually.",
      options,
    );
    this.name = "LockAcquisitionError";
    this.targetPath = targetPath;
    this.lockPath = lockPath;
    Object.setPrototypeOf(this, LockAcquisitionError.prototype);
  }
}

/**
 * Typed failure (B-W7-62): the held lease could not be renewed, so the
 * lock may have been stolen - the critical section is no longer
 * protected and the holder fails typed instead of proceeding unguarded.
 */
export class LockLeaseLostError extends Error {
  readonly targetPath: string;
  readonly lockPath: string;

  constructor(targetPath: string, lockPath: string, options?: { cause?: unknown }) {
    super(
      `The lock lease for ${targetPath} (${lockPath}) could not be renewed `
        + `(${describeLockCause(options?.cause)}). The lease may have been stolen or removed - `
        + "the critical section is NO LONGER protected; the held work fails typed instead of proceeding unguarded.",
      options,
    );
    this.name = "LockLeaseLostError";
    this.targetPath = targetPath;
    this.lockPath = lockPath;
    Object.setPrototypeOf(this, LockLeaseLostError.prototype);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ownerPath(lockPath: string, ownerToken: string): string {
  return join(lockPath, `${OWNER_PREFIX}${ownerToken}`);
}

async function removeIfStale(lockPath: string, staleMs: number): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(lockPath);
  } catch (error) {
    // The lock vanished between the EEXIST mkdir and this read - the
    // caller's next attempt re-races mkdir; anything else is real (B-W7-63).
    if (getErrorCode(error) === "ENOENT") return;
    throw error;
  }
  const leasePath = entries.length === 1 && entries[0]?.startsWith(OWNER_PREFIX)
    ? join(lockPath, entries[0])
    : lockPath;
  let stat;
  try {
    stat = await fs.stat(leasePath);
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") return;
    throw error;
  }
  if (Date.now() - stat.mtimeMs <= staleMs) return;
  try {
    if (leasePath !== lockPath) await fs.unlink(leasePath);
    await fs.rmdir(lockPath);
  } catch (error) {
    // A concurrent re-lock loses this race benignly; any other code is a
    // real failure and surfaces typed (B-W7-63).
    if (BENIGN_REMOVAL_CODES.has(getErrorCode(error) ?? "")) return;
    throw error;
  }
}

async function releaseIfOwner(lockPath: string, ownerToken: string): Promise<void> {
  try {
    // The exact marker gates non-recursive removal, so an old owner cannot remove its successor.
    await fs.unlink(ownerPath(lockPath, ownerToken));
    await fs.rmdir(lockPath);
  } catch {}
}

export async function withDirectoryLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  options?: {
    staleMs?: number;
    retryDelayMs?: number;
    retries?: number;
  },
): Promise<T> {
  const lockPath = `${targetPath}.lock`;
  const ownerToken = randomUUID();
  const leasePath = ownerPath(lockPath, ownerToken);
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
  const retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const retries = options?.retries ?? DEFAULT_MAX_RETRIES;

  await fs.mkdir(dirname(targetPath), { recursive: true });

  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.mkdir(lockPath, { mode: 0o700 });
      try {
        await fs.writeFile(leasePath, ownerToken, { flag: "wx", mode: 0o600 });
      } catch (error) {
        await fs.rmdir(lockPath).catch(() => {});
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          if (attempt >= retries) throw new Error(`Failed to acquire lock for ${targetPath}`);
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        throw error;
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw error;
      }

      try {
        await removeIfStale(lockPath, staleMs);
      } catch (staleError) {
        // Fail typed (B-W7-63): burning every retry to end in the generic
        // "Failed to acquire lock" hid the true cause - surface it now.
        throw new LockAcquisitionError(targetPath, lockPath, { cause: staleError });
      }
      if (attempt >= retries) {
        throw new Error(`Failed to acquire lock for ${targetPath}`);
      }
      await sleep(retryDelayMs * (attempt + 1));
    }
  }

  let settleLeaseLost!: (error: LockLeaseLostError) => void;
  const leaseLost = new Promise<never>((_, reject) => {
    settleLeaseLost = reject;
  });
  // Keeps a late rejection (after the race already settled with the
  // work's own outcome) from surfacing as an unhandled rejection.
  leaseLost.catch(() => {});

  const renewal = setInterval(() => {
    const now = new Date();
    fs.utimes(leasePath, now, now).then(undefined, (error) => {
      // Fail typed (B-W7-62): a swallowed renewal failure let the lock be
      // stolen mid-critical-section while the holder believed it protected.
      settleLeaseLost(new LockLeaseLostError(targetPath, lockPath, { cause: error }));
    });
  }, Math.max(1, Math.floor(staleMs / 3)));
  renewal.unref();

  const work = fn();
  // A secondary catch keeps a late work rejection (after a lease-loss
  // already failed the race) from surfacing unhandled; the race still
  // observes the rejection via `work` itself.
  work.catch(() => {});

  try {
    return await Promise.race([work, leaseLost]);
  } finally {
    clearInterval(renewal);
    await releaseIfOwner(lockPath, ownerToken);
  }
}
