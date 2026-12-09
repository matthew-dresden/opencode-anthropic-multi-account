import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getJsonErrorPosition } from "../shared/error-utils";
import { errorMessage } from "opencode-multi-account-core";

export interface ClaudeIdentity {
  deviceId: string;
  accountUuid: string;
}

/** B-W7-55: a candidate that exists but cannot be read or parsed. Absent
 * candidates (ENOENT) are legitimate silence - a fresh machine has no
 * ~/.claude.json yet - but a present-and-unreadable one silently degraded to
 * the empty identity and disabled the heartbeat with no signal anywhere. */
export interface ClaudeIdentityReadFailure {
  path: string;
  cause: string;
}

export interface ClaudeIdentityLoad {
  identity: ClaudeIdentity;
  readFailures: ClaudeIdentityReadFailure[];
}

interface ClaudeIdentityFile {
  userID?: string;
  accountUuid?: string;
  oauthAccount?: {
    accountUuid?: string;
  };
}

const EMPTY_IDENTITY: ClaudeIdentity = {
  deviceId: "",
  accountUuid: "",
};

let testOverrideIdentity: ClaudeIdentity | null = null;

function isErrnoAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return true;
  return error instanceof Error && errorMessage(error) === "ENOENT";
}

function describeCause(error: unknown): string {
  // The raw parse error is never interpolated: V8's message embeds a window
  // of the file content verbatim, and ~/.claude.json carries credential
  // material (the sibling anthropic-oauth.ts rationale). The surface keeps
  // the parse class and the tail-anchored position figure only; the errno
  // branches keep their typed messages (path + errno class, no content).
  if (error instanceof SyntaxError) {
    const position = getJsonErrorPosition(error);
    return position === "unknown"
      ? "JSON parse failed (invalid JSON)"
      : `JSON parse failed at position ${position}`;
  }
  return errorMessage(error);
}

function getCandidatePathsWithFailures(): {
  paths: string[];
  readFailures: ClaudeIdentityReadFailure[];
} {
  const home = homedir();
  const paths = [
    join(home, ".claude.json"),
    join(home, ".claude", ".claude.json"),
    join(home, ".claude", "claude.json"),
  ];
  const readFailures: ClaudeIdentityReadFailure[] = [];

  try {
    const backupDir = join(home, ".claude", "backups");
    const backups = readdirSync(backupDir)
      .filter((file) => file.startsWith(".claude.json.backup."))
      .sort()
      .reverse();

    for (const backup of backups) {
      paths.push(join(backupDir, backup));
    }
  } catch (error) {
    if (!isErrnoAbsent(error)) {
      readFailures.push({ path: join(home, ".claude", "backups"), cause: describeCause(error) });
    }
  }

  return { paths, readFailures };
}

type IdentityFileOutcome =
  | { kind: "identity"; identity: ClaudeIdentity }
  | { kind: "no-identity" }
  | { kind: "absent" }
  | { kind: "unreadable"; cause: string };

function parseIdentityFile(path: string): IdentityFileOutcome {
  try {
    const data = JSON.parse(readFileSync(path, "utf-8")) as ClaudeIdentityFile;

    // A file with ONLY an account uuid is identity-bearing: the persisted
    // mint (B-W7-54) writes exactly that shape, and dropping it here would
    // churn the identity on the next login. Absence of all three fields is
    // the legitimate no-identity case.
    if (!data.userID && !data.accountUuid && !data.oauthAccount?.accountUuid) {
      return { kind: "no-identity" };
    }

    return {
      kind: "identity",
      identity: {
        deviceId: data.userID ?? "",
        accountUuid: data.oauthAccount?.accountUuid ?? data.accountUuid ?? "",
      },
    };
  } catch (error) {
    if (isErrnoAbsent(error)) {
      return { kind: "absent" };
    }

    return { kind: "unreadable", cause: describeCause(error) };
  }
}

export function loadClaudeIdentityWithFailures(): ClaudeIdentityLoad {
  if (testOverrideIdentity) {
    return { identity: testOverrideIdentity, readFailures: [] };
  }

  const { paths, readFailures } = getCandidatePathsWithFailures();

  for (const path of paths) {
    const outcome = parseIdentityFile(path);
    if (outcome.kind === "identity") {
      return { identity: outcome.identity, readFailures };
    }
    if (outcome.kind === "unreadable") {
      readFailures.push({ path, cause: outcome.cause });
    }
  }

  return { identity: EMPTY_IDENTITY, readFailures };
}

export function loadClaudeIdentity(): ClaudeIdentity {
  return loadClaudeIdentityWithFailures().identity;
}

/** B-W7-54 (redesigned): identity continuity comes from persistence. The
 * OAuth login mints a fresh account uuid when neither the token response nor
 * the local identity files carry one - the bootstrap case, not a refusal -
 * and writes it back here so the NEXT login reads the same identity instead
 * of churning. The primary candidate is the merge target: an existing file
 * is read-modify-written (Claude owns the file's other fields), a fresh
 * machine gets a minimal one created. An unparsable existing file is left
 * untouched - the reader surfaces that corruption at error level (B-W7-55),
 * and a silent clobber would destroy Claude's own state. */
export function persistClaudeIdentityAccountUuid(accountUuid: string): void {
  const home = homedir();
  const candidates = [
    join(home, ".claude.json"),
    join(home, ".claude", ".claude.json"),
    join(home, ".claude", "claude.json"),
  ];
  let target: string | null = null;
  let record: Record<string, unknown> = {};
  for (const candidate of candidates) {
    let raw: string;
    try {
      raw = readFileSync(candidate, "utf-8");
    } catch {
      continue; // absent: try the next candidate (unreadable writes would fail the same way)
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      target = candidate;
      record = parsed as Record<string, unknown>;
      break;
    } catch {
      return; // exists but unparsable: never clobber Claude's own state (the reader surfaces it, B-W7-55)
    }
  }
  const writeTarget = target ?? candidates[0]!; // fresh machine: create the primary
  record.accountUuid = accountUuid;
  mkdirSync(dirname(writeTarget), { recursive: true });
  writeFileSync(writeTarget, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
}

export function setClaudeIdentityForTest(identity: ClaudeIdentity | null): void {
  testOverrideIdentity = identity;
}

export function resetClaudeIdentityForTest(): void {
  testOverrideIdentity = null;
}
