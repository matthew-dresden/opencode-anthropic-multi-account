import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import { errorMessage } from "opencode-multi-account-core";

/**
 * Shared spawn + teardown for short-lived child processes: the throwaway
 * `claude --print -p hi` capture children (fingerprint capture and template
 * drift check) and, through the `capture-child` subpath export, the cli's
 * opencode/codex smoke children.
 *
 * Contract: the returned promise settles only after the spawned child has
 * exited, and the child's whole process group (POSIX) / process tree
 * (Windows) is terminated on every path - clean exit, non-zero exit, timeout,
 * spawn error, and parent exit (`exit`, SIGINT, SIGTERM, SIGHUP). A caller's
 * `await` therefore means the child and its descendants are gone.
 *
 * "Capture child" is this engine's historical name, kept for the exported
 * identifiers (`runCaptureChild`, `CaptureChildError`, ...), the component
 * string in error messages and the `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` env
 * variable; none of them changed when the cli smoke children started using it.
 *
 * Known limit: settlement waits for the child's `close` event, which only
 * fires once its stdout/stderr pipes are closed. A descendant that leaves the
 * process group (e.g. via `setsid`) and keeps those pipes open is outside the
 * group kill and can delay settlement until it closes them.
 *
 * Output handling is chosen per call (`CaptureChildOptions.output`): the
 * default keeps only a bounded stderr tail and ignores stdout (the claude
 * capture sites); `"full"` buffers the complete stdout and stderr.
 */

const COMPONENT = "provider-claude-code capture child";

export const CAPTURE_KILL_GRACE_ENV = "KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS";

// Used only when CAPTURE_KILL_GRACE_ENV is unset; a set-but-malformed value
// fails typed instead of falling back to this.
const DEFAULT_CAPTURE_KILL_GRACE_MS = 2_000;

// setTimeout fires immediately (with a warning) above this bound.
const MAX_TIMER_MS = 2_147_483_647;

const STDERR_TAIL_CHARS = 4000;
const STDERR_EXCERPT_CHARS = 400;

const PARENT_EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

type ParentExitSignal = (typeof PARENT_EXIT_SIGNALS)[number];

export class CaptureChildError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CaptureChildError";
  }
}

/**
 * - `"stderr-tail"` (default): stdout is ignored and `stderr` keeps only its last 4000 characters.
 * - `"full"`: stdout and stderr are both piped and returned complete and untruncated.
 */
export type CaptureChildOutput = "stderr-tail" | "full";

export interface CaptureChildOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  output?: CaptureChildOutput;
  windowsHide?: boolean;
  windowsVerbatimArguments?: boolean;
}

export interface CaptureChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Empty unless `output: "full"` was requested. */
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * The shared tail of every typed capture failure that follows an abnormal
 * child exit: the exit code or signal, plus a stderr excerpt when there is one.
 */
export function describeCaptureChildExit(outcome: CaptureChildResult): string {
  const excerpt = outcome.stderr.trim().replace(/\s+/g, " ").slice(-STDERR_EXCERPT_CHARS);
  return `the spawned claude exited ${outcome.signal ? `on signal ${outcome.signal}` : `with exit code ${outcome.code}`}`
    + (excerpt ? `; stderr: ${excerpt}` : "; the spawned claude produced no stderr");
}

/**
 * Grace between SIGTERM and SIGKILL of the spawned child's process group.
 * Unset uses the default; a set value that is not a non-negative integer
 * number of milliseconds fails typed.
 */
export function readCaptureKillGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[CAPTURE_KILL_GRACE_ENV];
  if (raw === undefined) return DEFAULT_CAPTURE_KILL_GRACE_MS;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed > MAX_TIMER_MS) {
    throw new CaptureChildError(
      `${COMPONENT}: ${CAPTURE_KILL_GRACE_ENV}="${raw}" is not a non-negative integer number of milliseconds (at most ${MAX_TIMER_MS}) - set it to a value like 2000, or unset it to use the default ${DEFAULT_CAPTURE_KILL_GRACE_MS}`,
    );
  }
  return parsed;
}

function isMissingProcessError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH";
}

function isPermissionError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EPERM";
}

function describeError(error: unknown): string {
  return errorMessage(error);
}

// True while the group still has a member that is running. A zombie (Z), a
// dead entry (X) and a process already exiting (macOS E) have been killed and
// only await their reaper.
function groupHasLiveMembers(pgid: number): boolean {
  let table: string;
  try {
    table = execFileSync("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8" });
  } catch (cause) {
    throw new CaptureChildError(
      `${COMPONENT}: could not list processes to inspect the group of pid ${pgid}: ${describeError(cause)} - the capture child may still be running; terminate it manually`,
      { cause },
    );
  }
  return table.split("\n").some((line) => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pgid && state !== undefined && !/^[ZX]|E/.test(state);
  });
}

// Signals the spawned child's process group. The child is spawned detached
// (its own group, pgid === pid), so `-pid` reaches the child and every
// descendant. An already-gone group (ESRCH) is the goal state, not a failure.
//
// macOS (and some BSDs) answer EPERM instead of ESRCH for a group that holds
// only zombies, and transiently while a member is mid fork/exec - a child
// spawning its own helpers hits exactly that window. The group belongs
// to this user's own child, so EPERM is never a real permission problem here:
// it is retried (each retry first inspects the group) until the group has no
// live member or `boundMs` elapses - always after at least one retry - in
// which case it fails typed.
function signalGroup(pid: number, signal: NodeJS.Signals, boundMs: number): void {
  if (process.platform === "win32") {
    killWindowsTree(pid);
    return;
  }
  const deadline = Date.now() + boundMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (cause) {
      if (isMissingProcessError(cause)) return;
      if (!isPermissionError(cause)) {
        throw new CaptureChildError(
          `${COMPONENT}: could not send ${signal} to the process group of pid ${pid}: ${describeError(cause)} - the capture child may still be running; terminate it manually`,
          { cause },
        );
      }
      if (!groupHasLiveMembers(pid)) return;
      if (attempt > 1 && Date.now() >= deadline) {
        throw new CaptureChildError(
          `${COMPONENT}: ${signal} to the process group of pid ${pid} kept failing with EPERM for ${boundMs}ms (bound: ${CAPTURE_KILL_GRACE_ENV}) while the group still has live members - the capture child may still be running; terminate it manually`,
          { cause },
        );
      }
    }
  }
}

// Windows has no process groups or graceful console termination: the whole
// tree is force-killed. taskkill exits 128 when the pid is already gone.
function killWindowsTree(pid: number): void {
  const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) {
    throw new CaptureChildError(
      `${COMPONENT}: taskkill could not be run for pid ${pid}: ${result.error.message} - the capture child may still be running; terminate it manually`,
      { cause: result.error },
    );
  }
  if (result.status !== 0 && result.status !== 128) {
    throw new CaptureChildError(
      `${COMPONENT}: taskkill /T /F for pid ${pid} exited with status ${String(result.status)}: ${result.stderr.trim()} - the capture child may still be running; terminate it manually`,
    );
  }
}

// pid (== pgid) -> the kill bound read for that child's run.
const liveCaptureGroups = new Map<number, number>();
let parentExitHandlersInstalled = false;

function killLiveGroupsSync(): void {
  const failures: Error[] = [];
  for (const [pid, graceMs] of liveCaptureGroups) {
    try {
      signalGroup(pid, "SIGKILL", graceMs);
    } catch (cause) {
      failures.push(cause instanceof Error ? cause : new Error(errorMessage(cause)));
    }
  }
  liveCaptureGroups.clear();
  if (failures.length > 0) {
    throw new CaptureChildError(
      `${COMPONENT}: parent-exit cleanup failed for ${failures.length} capture group(s): ${failures.map((failure) => failure.message).join("; ")}`,
    );
  }
}

function onParentExit(): void {
  killLiveGroupsSync();
}

const signalHandlers = new Map<ParentExitSignal, () => void>();

function createSignalHandler(signal: ParentExitSignal): () => void {
  return () => {
    try {
      killLiveGroupsSync();
    } catch (error) {
      // The re-raise below terminates the process before an uncaught throw
      // could print, so the failure is written to stderr (fd 2) directly.
      writeSync(2, `${describeError(error)}\n`);
    } finally {
      // A signal listener replaces the default terminate-on-signal action.
      // Drop ours; when nobody else handles the signal, re-raise it so the
      // process still terminates as it would have without this module.
      uninstallParentExitHandlers();
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal);
      }
    }
  };
}

function installParentExitHandlers(): void {
  if (parentExitHandlersInstalled) return;
  parentExitHandlersInstalled = true;
  process.on("exit", onParentExit);
  for (const signal of PARENT_EXIT_SIGNALS) {
    const handler = createSignalHandler(signal);
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
}

function uninstallParentExitHandlers(): void {
  if (!parentExitHandlersInstalled) return;
  parentExitHandlersInstalled = false;
  process.off("exit", onParentExit);
  for (const [signal, handler] of signalHandlers) {
    process.off(signal, handler);
  }
  signalHandlers.clear();
}

function registerLiveGroup(pid: number, graceMs: number): void {
  liveCaptureGroups.set(pid, graceMs);
}

function unregisterLiveGroup(pid: number | undefined): void {
  if (pid !== undefined) liveCaptureGroups.delete(pid);
  if (liveCaptureGroups.size === 0) uninstallParentExitHandlers();
}

/**
 * Spawns the child in its own process group and resolves with its
 * exit outcome after it has exited and its group has been terminated.
 * Rejects (typed) on a spawn failure, a malformed grace env value, or a
 * termination failure. A timeout resolves with `timedOut: true`; the caller
 * owns the message for it.
 */
export async function runCaptureChild(options: CaptureChildOptions): Promise<CaptureChildResult> {
  // Read before spawning so a malformed value fails with no child to reap.
  const graceMs = readCaptureKillGraceMs();
  const output: CaptureChildOutput = options.output ?? "stderr-tail";

  // The handlers must be live BEFORE the child exists: once spawn() returns the
  // child can already be running, and a signal that lands before the handlers
  // are installed would take the default action and kill this process with the
  // spawned child still running. (JS handlers cannot run between spawn() and
  // registerLiveGroup(), so the group is always registered by the time they do.)
  installParentExitHandlers();

  return await new Promise<CaptureChildResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", output === "full" ? "pipe" : "ignore", "pipe"],
        // POSIX: own process group so the whole subtree can be signalled.
        // Windows: detaching opens a separate console and is not needed - the
        // tree is killed with taskkill /T.
        detached: process.platform !== "win32",
        windowsHide: options.windowsHide,
        windowsVerbatimArguments: options.windowsVerbatimArguments,
      });
    } catch (error) {
      // spawn() throws synchronously for invalid options: no child exists, so
      // the handlers installed above have nothing to guard.
      unregisterLiveGroup(undefined);
      reject(error);
      return;
    }

    const pid = child.pid;
    let stdoutText = "";
    let stderrText = "";
    let timedOut = false;
    let settled = false;
    let terminationFailure: Error | undefined;
    let spawnFailure: Error | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    let timeoutTimer: NodeJS.Timeout | undefined;

    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      unregisterLiveGroup(pid);
      settle();
    };

    const guardedSignalGroup = (signal: NodeJS.Signals): void => {
      if (pid === undefined) return;
      try {
        signalGroup(pid, signal, graceMs);
      } catch (cause) {
        terminationFailure = cause instanceof Error ? cause : new Error(errorMessage(cause));
        // Termination itself failed, so no close event can be guaranteed:
        // surface the failure now rather than hanging the caller.
        finish(() => reject(terminationFailure));
      }
    };

    // SIGTERM the group, then SIGKILL whatever remains once the bounded grace
    // elapses (or earlier, when the child exits and leaves stragglers).
    const terminate = (): void => {
      if (graceTimer !== undefined || settled) return;
      guardedSignalGroup("SIGTERM");
      graceTimer = setTimeout(() => guardedSignalGroup("SIGKILL"), graceMs);
    };

    if (pid === undefined) {
      // Spawn failed (ENOENT, EACCES, ...): there is no child and no group.
      child.once("error", (error) => finish(() => reject(error)));
      return;
    }

    registerLiveGroup(pid, graceMs);
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);

    // Decoding through the stream keeps a multi-byte character that straddles
    // two chunks intact.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutText = `${stdoutText}${chunk}`;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderrText = `${stderrText}${chunk}`;
      if (output === "stderr-tail" && stderrText.length > STDERR_TAIL_CHARS) {
        stderrText = stderrText.slice(-STDERR_TAIL_CHARS);
      }
    });

    child.once("error", (error) => {
      spawnFailure = error;
      guardedSignalGroup("SIGKILL");
    });

    // The leader is gone; descendants (which may hold stderr open and delay
    // the close event) are killed so the close event can follow.
    child.once("exit", () => guardedSignalGroup("SIGKILL"));

    child.once("close", (code, signal) => {
      finish(() => {
        if (spawnFailure) {
          reject(spawnFailure);
          return;
        }
        resolve({ code, signal, stdout: stdoutText, stderr: stderrText, timedOut });
      });
    });
  });
}
