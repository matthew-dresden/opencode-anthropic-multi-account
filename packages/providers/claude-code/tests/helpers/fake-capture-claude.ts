import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killIfAlive, readCapturePids } from "./process-liveness";

export type FakeClaudeMode =
  | "exit-clean"
  | "exit-error"
  | "hang"
  | "hang-ignore-sigterm";

// A fake claude CLI (plain .js, spawned through process.execPath like a real
// node-script binary). It publishes its own pid and the pid of a grandchild
// that ignores SIGTERM (so only a group kill can reap it), then behaves as the
// mode dictates. Pid files are written via rename so a reader never sees a
// partial pid.
const FAKE_CLAUDE_SCRIPT = `
const { spawn } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.FAKE_CLAUDE_DIR;
const mode = process.env.FAKE_CLAUDE_MODE;
function publish(name, pid) {
  const tmp = join(dir, name + ".tmp");
  writeFileSync(tmp, String(pid));
  renameSync(tmp, join(dir, name));
}
if (mode === "hang-ignore-sigterm") process.on("SIGTERM", () => {});
const grandchild = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
  { stdio: "ignore" },
);
publish("grandchild.pid", grandchild.pid);
publish("child.pid", process.pid);
if (mode === "exit-clean") process.exit(0);
if (mode === "exit-error") {
  process.stderr.write("simulated claude failure\\n");
  process.exit(3);
}
setInterval(() => {}, 1000);
`;

export interface FakeClaude {
  dir: string;
  binaryPath: string;
  /** Environment the capture child inherits: tells the fake where to publish and how to behave. */
  env: Record<string, string>;
}

export async function createFakeClaude(mode: FakeClaudeMode): Promise<FakeClaude> {
  const dir = await mkdtemp(join(tmpdir(), "kyoli-fake-claude-"));
  const binaryPath = join(dir, "fake-claude.js");
  await writeFile(binaryPath, FAKE_CLAUDE_SCRIPT, "utf8");
  return {
    dir,
    binaryPath,
    env: {
      KYOLI_CLAUDE_CODE_PATH: binaryPath,
      FAKE_CLAUDE_DIR: dir,
      FAKE_CLAUDE_MODE: mode,
    },
  };
}

/** Removes the fake's directory and SIGKILLs any pid it published that a failing assertion left alive. */
export async function disposeFakeClaude(fake: FakeClaude): Promise<void> {
  try {
    const pids = await readCapturePids(fake.dir);
    if (pids) {
      killIfAlive(pids.child);
      killIfAlive(pids.grandchild);
    }
  } finally {
    await rm(fake.dir, { recursive: true, force: true });
  }
}
