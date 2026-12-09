import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getJsonErrorPosition } from "./json-parse-error";
import { errorMessage } from "opencode-multi-account-core";

export interface ClaudeCodeIdentity {
  accountUuid?: string;
  deviceId?: string;
}

interface ClaudeIdentityFile {
  accountUuid?: unknown;
  deviceId?: unknown;
  installId?: unknown;
  oauthAccount?: {
    accountUuid?: unknown;
  };
  userID?: unknown;
}

let cachedIdentity: ClaudeCodeIdentity | undefined;
let testIdentity: ClaudeCodeIdentity | undefined;
let testHomeDir: string | undefined;

// B-W7-99: a corrupt identity file used to collapse into an empty identity,
// which made the provider ship a per-restart-random fallback device id. A
// file that exists but cannot be read or parsed now fails typed, naming the
// path and the cause; only genuinely absent files stay benign.
export class ClaudeCodeIdentityReadError extends Error {
  readonly failures: Array<{ path: string; message: string }>;

  constructor(
    message: string,
    options: { failures: Array<{ path: string; message: string }>; cause?: unknown } = { failures: [] },
  ) {
    super(message);
    this.name = "ClaudeCodeIdentityReadError";
    this.failures = options.failures;
    const firstCause = options.failures[0];
    if (options.cause !== undefined) this.cause = options.cause;
    else if (firstCause) this.cause = new Error(firstCause.message);
  }
}

export function loadClaudeCodeIdentity(): ClaudeCodeIdentity {
  if (testIdentity) return testIdentity;
  if (cachedIdentity) return cachedIdentity;

  cachedIdentity = findClaudeCodeIdentity();
  return cachedIdentity;
}

export function resetClaudeCodeIdentityForTest(): void {
  cachedIdentity = undefined;
  testIdentity = undefined;
}

// Test seam: points the candidate-path lookup at a fixture directory instead of
// the real home. Default behavior (null) is unchanged.
export function setClaudeCodeIdentityHomeForTest(home: string | null): void {
  testHomeDir = home ?? undefined;
}

export function setClaudeCodeIdentityForTest(identity: ClaudeCodeIdentity): void {
  testIdentity = identity;
}

function findClaudeCodeIdentity(): ClaudeCodeIdentity {
  const failures: Array<{ path: string; message: string }> = [];
  let filesSeen = 0;

  for (const path of getCandidatePaths()) {
    const outcome = readIdentityFile(path);
    if ("identity" in outcome) {
      const identity = outcome.identity;
      if (identity.deviceId || identity.accountUuid) return identity;
      continue;
    }
    filesSeen += 1;
    failures.push({ path, message: outcome.message });
  }

  if (filesSeen > 0 && failures.length === filesSeen) {
    // Every identity file that exists failed to read or parse - the fallback
    // device id would be per-restart random. Fail typed instead.
    throw new ClaudeCodeIdentityReadError(
      `the claude code identity could not be read: ${failures
        .map((failure) => `${failure.path} (${failure.message})`)
        .join("; ")} - repair or remove the named claude identity file(s); requests will not go out with a per-restart random device id`,
      { failures },
    );
  }

  return {};
}

function getCandidatePaths(): string[] {
  const home = testHomeDir ?? homedir();
  const paths = [
    join(home, ".claude.json"),
    join(home, ".claude", ".claude.json"),
    join(home, ".claude", "claude.json"),
  ];

  try {
    const backupDir = join(home, ".claude", "backups");
    const backups = readdirSync(backupDir)
      .filter((file) => file.startsWith(".claude.json.backup."))
      .sort()
      .reverse();
    for (const backup of backups) {
      paths.push(join(backupDir, backup));
    }
  } catch {
    // No backup directory is a normal state.
  }

  return paths;
}

type IdentityFileOutcome =
  | { identity: ClaudeCodeIdentity }
  | { message: string };

function describeCause(error: unknown): string {
  // The raw parse error is never interpolated: V8's message embeds a window
  // of the file content verbatim (the Unexpected-token error class quotes
  // the surrounding snippet), and ~/.claude.json carries credential
  // material (the anthropic-multi-account identity.ts B-W7-55 exemplar,
  // mirrored byte-consistently). The surface keeps the parse class and the
  // tail-anchored position figure only; the errno branches keep their typed
  // messages (path + errno class, no content).
  if (error instanceof SyntaxError) {
    const position = getJsonErrorPosition(error);
    return position === "unknown"
      ? "JSON parse failed (invalid JSON)"
      : `JSON parse failed at position ${position}`;
  }
  return errorMessage(error);
}

function readIdentityFile(path: string): IdentityFileOutcome {
  try {
    const payload = JSON.parse(readFileSync(path, "utf-8")) as ClaudeIdentityFile;
    return {
      identity: {
        accountUuid: readString(payload.oauthAccount?.accountUuid) ?? readString(payload.accountUuid),
        deviceId: readString(payload.userID) ?? readString(payload.installId) ?? readString(payload.deviceId),
      },
    };
  } catch (cause) {
    // A missing candidate file is a normal state (fresh machine, no backups).
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return { identity: {} };
    }
    return { message: describeCause(cause) };
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
