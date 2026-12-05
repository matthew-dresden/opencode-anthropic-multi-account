import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getJsonErrorPosition } from "../shared/error-utils";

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
  return error instanceof Error && error.message === "ENOENT";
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
  return error instanceof Error ? error.message : String(error);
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

    if (!data.userID) {
      return { kind: "no-identity" };
    }

    return {
      kind: "identity",
      identity: {
        deviceId: data.userID,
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

export function setClaudeIdentityForTest(identity: ClaudeIdentity | null): void {
  testOverrideIdentity = identity;
}

export function resetClaudeIdentityForTest(): void {
  testOverrideIdentity = null;
}
