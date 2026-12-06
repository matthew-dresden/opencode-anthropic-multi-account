import { execFileSync, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Bounds for the bounded readiness polls below. Both are env-configurable so a
// loaded CI host can widen them; the defaults only apply when the variable is
// unset, and a malformed value fails loudly.
const READY_BOUND_ENV = "KYOLI_TEST_READY_BOUND_MS";
const GONE_BOUND_ENV = "KYOLI_TEST_GONE_BOUND_MS";
const DEFAULT_READY_BOUND_MS = 20_000;
const DEFAULT_GONE_BOUND_MS = 15_000;
const POLL_INTERVAL_MS = 20;

function readBound(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name}="${raw}" is not a non-negative integer number of milliseconds`);
  }
  return parsed;
}

export interface CapturePids {
  child: number;
  grandchild: number;
}

// A zombie (Z), dead (X) or exiting (macOS E) process has been killed and only
// awaits its reaper (init, for an orphan - which can lag on a loaded host); it
// is not a running process.
function isZombie(pid: number): boolean {
  const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
  return /^[ZX]|E/.test(state);
}

function describeProcess(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "pid=,ppid=,pgid=,stat=,command=", "-p", String(pid)], { encoding: "utf8" }).trim().slice(0, 160);
  } catch (error) {
    return `ps failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** True while the pid is a running (non-zombie) process. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
  try {
    return !isZombie(pid);
  } catch (error) {
    // ps exits 1 when the pid vanished between the two probes: gone.
    if (error instanceof Error && "status" in error && error.status === 1) return false;
    throw error;
  }
}

async function pollUntil<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  boundMs: number,
  describeTimeout: () => string,
): Promise<T> {
  const deadline = Date.now() + boundMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(describeTimeout());
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

async function readPidFile(path: string): Promise<number | undefined> {
  try {
    const text = await readFile(path, "utf8");
    return /^\d+$/.test(text) ? Number(text) : undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** The pids the fake claude has published so far; undefined until both exist. */
export async function readCapturePids(dir: string): Promise<CapturePids | undefined> {
  const child = await readPidFile(join(dir, "child.pid"));
  const grandchild = await readPidFile(join(dir, "grandchild.pid"));
  return child !== undefined && grandchild !== undefined ? { child, grandchild } : undefined;
}

/** Waits until the fake claude has published its own pid and its grandchild's pid. */
export async function waitForCapturePids(dir: string): Promise<CapturePids> {
  return await pollUntil(() => readCapturePids(dir), readBound(READY_BOUND_ENV, DEFAULT_READY_BOUND_MS), () => `the fake claude never published its pid files in ${dir}`);
}

/** Resolves with the process's exit status; fails (naming `label()`) when it has not exited within the readiness bound. */
export async function waitForProcessExit(
  child: ChildProcess,
  label: () => string,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  const boundMs = readBound(READY_BOUND_ENV, DEFAULT_READY_BOUND_MS);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label()} did not exit within ${boundMs}ms`)), boundMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves once `kill(pid, 0)` reports ESRCH; fails with the live pid named otherwise. */
export async function waitForPidGone(pid: number, label: string): Promise<void> {
  await pollUntil(
    () => (isAlive(pid) ? undefined : true),
    readBound(GONE_BOUND_ENV, DEFAULT_GONE_BOUND_MS),
    () => `${label} (pid ${pid}) is still running after the capture finished - the capture child leaked (ps: ${describeProcess(pid)})`,
  );
}

/** Test teardown: SIGKILLs whatever a failing assertion left running. */
export function killIfAlive(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    // Already gone is the goal state.
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}
