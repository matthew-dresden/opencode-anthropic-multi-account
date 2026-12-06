import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killIfAlive, readAllPublishedPids } from "./process-liveness";

export type FakeChildMode =
  | "exit-clean"
  | "exit-error"
  | "die-by-sigkill"
  | "hang"
  | "hang-ignore-sigterm";

/** How one invocation of the fake child behaves. */
export interface FakeChildRun {
  mode: FakeChildMode;
  /** Written to the child's stdout (synchronously) before the mode takes effect. */
  stdout?: string;
  /** Written to the child's stderr (synchronously) before the mode takes effect. */
  stderr?: string;
  /** Files (relative to the child's cwd) written before the mode takes effect, e.g. a tool-run result. */
  cwdFiles?: Record<string, string>;
}

export const FAKE_CHILD_DIR_ENV = "FAKE_CHILD_DIR";
/** Holds the PATH of the run-spec JSON file, never the specs themselves (see RUNS_FILE_NAME). */
export const FAKE_CHILD_RUNS_FILE_ENV = "FAKE_CHILD_RUNS_FILE";
// The run specs can carry very large stdout/stderr strings. They travel in a
// file inside the fake's own directory, not in the environment: Linux rejects a
// spawn with E2BIG when one env string exceeds MAX_ARG_STRLEN (131072 bytes),
// which macOS does not enforce.
const RUNS_FILE_NAME = "runs.json";
/** The environment keys a fake child reads; tests that install a fake save and restore these. */
export const FAKE_CHILD_ENV_KEYS = [FAKE_CHILD_DIR_ENV, FAKE_CHILD_RUNS_FILE_ENV] as const;

// A fake child CLI: a node script that, when created executable, carries an
// absolute-path shebang so it can be spawned directly as a command exactly like
// a real opencode/codex binary (non-executable it is only run through
// process.execPath, which is how the claude capture reaches its fake). Per invocation it claims the
// next run number atomically, publishes its own pid and the pid of a grandchild
// that ignores SIGTERM (so only a group kill can reap it), then behaves as that
// run's spec dictates (the last spec repeats for further invocations). Pid
// files are written via rename so a reader never sees a partial pid; their
// names are helpers/process-liveness' pidFileName.
function fakeChildScript(executable: boolean): string {
  if (executable && /\s/.test(process.execPath)) {
    throw new Error(`process.execPath (${process.execPath}) contains whitespace and cannot be used as a script shebang`);
  }
  return `${executable ? `#!${process.execPath}\n` : ""}const { spawn } = require("node:child_process");
const { closeSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.${FAKE_CHILD_DIR_ENV};
const runs = JSON.parse(readFileSync(process.env.${FAKE_CHILD_RUNS_FILE_ENV}, "utf8"));
let run = 1;
for (;;) {
  try {
    closeSync(openSync(join(dir, "run-" + run + ".claimed"), "wx"));
    break;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    run += 1;
  }
}
const spec = runs[Math.min(run, runs.length) - 1];
function publish(kind, pid) {
  const name = kind + "." + run + ".pid";
  const tmp = join(dir, name + ".tmp");
  writeFileSync(tmp, String(pid));
  renameSync(tmp, join(dir, name));
}
if (spec.mode === "hang-ignore-sigterm") process.on("SIGTERM", () => {});
const grandchild = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
  { stdio: "ignore" },
);
publish("grandchild", grandchild.pid);
publish("child", process.pid);
for (const [name, text] of Object.entries(spec.cwdFiles ?? {})) writeFileSync(name, text);
if (spec.stdout) writeSync(1, spec.stdout);
if (spec.stderr) writeSync(2, spec.stderr);
if (spec.mode === "exit-clean") process.exit(0);
if (spec.mode === "exit-error") process.exit(3);
if (spec.mode === "die-by-sigkill") process.kill(process.pid, "SIGKILL");
setInterval(() => {}, 1000);
`;
}

export interface FakeChild {
  dir: string;
  binaryPath: string;
  /** Environment the spawned child inherits: tells the fake where to publish and where its run specs file is (paths only, never the specs). */
  env: Record<string, string>;
}

export interface CreateFakeChildOptions {
  /** One entry per invocation, in order; the last entry applies to every later invocation. */
  runs: FakeChildRun[];
  dirPrefix: string;
  fileName: string;
  /** Mark the script executable (shebang + chmod) so the code under test can spawn it directly. */
  executable: boolean;
}

export async function createFakeChild(options: CreateFakeChildOptions): Promise<FakeChild> {
  if (options.runs.length === 0) throw new Error("a fake child needs at least one run spec");
  const dir = await mkdtemp(join(tmpdir(), options.dirPrefix));
  const binaryPath = join(dir, options.fileName);
  const runsFilePath = join(dir, RUNS_FILE_NAME);
  await writeFile(runsFilePath, JSON.stringify(options.runs), "utf8");
  await writeFile(binaryPath, fakeChildScript(options.executable), "utf8");
  if (options.executable) await chmod(binaryPath, 0o755);
  return {
    dir,
    binaryPath,
    env: {
      [FAKE_CHILD_DIR_ENV]: dir,
      [FAKE_CHILD_RUNS_FILE_ENV]: runsFilePath,
    },
  };
}

/** Removes the fake's directory and SIGKILLs every pid it published that a failing assertion left alive. */
export async function disposeFakeChild(fake: FakeChild): Promise<void> {
  try {
    for (const pid of await readAllPublishedPids(fake.dir)) killIfAlive(pid);
  } finally {
    await rm(fake.dir, { recursive: true, force: true });
  }
}
