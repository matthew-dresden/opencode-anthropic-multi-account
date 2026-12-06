import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureClaudeCodeWireRequest } from "../src/template-drift";
import { captureLiveTemplateAsync } from "../src/fingerprint-capture";
import {
  createFakeClaude,
  disposeFakeClaude,
  type FakeClaude,
  type FakeClaudeMode,
} from "./helpers/fake-capture-claude";
import { FAKE_CHILD_DIR_ENV, FAKE_CHILD_ENV_KEYS } from "./helpers/fake-child-tree";
import { isAlive, killIfAlive, pidFileName, waitForChildTreePids, waitForPidGone, waitForProcessExit } from "./helpers/process-liveness";

// B-W7-151: the capture child (and its descendants) must be gone whenever the
// capture helper's promise settles - and when the parent process exits mid
// capture. Every case runs through the REAL production capture sites with a
// fake claude binary that leaves a SIGTERM-ignoring grandchild behind.

const CAPTURE_TIMEOUT_ENV = "KYOLI_TEST_CAPTURE_TIMEOUT_MS";
const DEFAULT_CAPTURE_TIMEOUT_MS = 4_000;
// Generous per-test ceiling: each case waits on real processes (and the
// readiness bounds in helpers/process-liveness) on a possibly loaded host.
const TEST_TIMEOUT_MS = 90_000;
const GRACE_ENV = "KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS";
const GRACE_PROBE_MS = 1_500;
const GRACE_SLACK_MS = 100;

function readCaptureTimeoutMs(): number {
  const raw = process.env[CAPTURE_TIMEOUT_ENV];
  if (raw === undefined) return DEFAULT_CAPTURE_TIMEOUT_MS;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${CAPTURE_TIMEOUT_ENV}="${raw}" is not a non-negative integer number of milliseconds`);
  }
  return parsed;
}

interface CaptureSite {
  name: string;
  moduleFile: string;
  /** Runs one capture and returns the typed failure message ("resolved" when it did not fail). */
  run: (timeoutMs: number) => Promise<string>;
  /** Source of the same call for the parent-exit script (an ESM module namespace named `mod`). */
  scriptCall: string;
}

const SITES: CaptureSite[] = [
  {
    name: "fingerprint capture (captureLiveTemplateAsync)",
    moduleFile: "fingerprint-capture.ts",
    run: async (timeoutMs) => {
      try {
        await captureLiveTemplateAsync(timeoutMs);
        return "resolved";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    scriptCall: "mod.captureLiveTemplateAsync(600000)",
  },
  {
    name: "template drift (captureClaudeCodeWireRequest)",
    moduleFile: "template-drift.ts",
    run: async (timeoutMs) => {
      const outcome = await captureClaudeCodeWireRequest({ timeoutMs });
      return outcome.captureError ?? "resolved";
    },
    scriptCall: "mod.captureClaudeCodeWireRequest({ timeoutMs: 600000 })",
  },
];

const FAKE_ENV_KEYS = ["KYOLI_CLAUDE_CODE_PATH", ...FAKE_CHILD_ENV_KEYS, GRACE_ENV];
let savedEnv: Record<string, string | undefined>;
let fakes: FakeClaude[];

beforeEach(() => {
  savedEnv = Object.fromEntries(FAKE_ENV_KEYS.map((key) => [key, process.env[key]]));
  fakes = [];
});

afterEach(async () => {
  for (const key of FAKE_ENV_KEYS) {
    const previous = savedEnv[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  await Promise.all(fakes.splice(0).map(disposeFakeClaude));
});

async function installFake(mode: FakeClaudeMode): Promise<FakeClaude> {
  const fake = await createFakeClaude(mode);
  fakes.push(fake);
  Object.assign(process.env, fake.env);
  return fake;
}

async function expectCaptureTreeGone(fake: FakeClaude): Promise<void> {
  const pids = await waitForChildTreePids(fake.dir);
  await waitForPidGone(pids.child, "the spawned claude");
  await waitForPidGone(pids.grandchild, "the spawned claude's grandchild");
}

describe.each(SITES)("$name reaps its capture child", { timeout: TEST_TIMEOUT_MS }, (site) => {
  it("after a clean exit that leaves a grandchild behind", async () => {
    const fake = await installFake("exit-clean");
    const message = await site.run(readCaptureTimeoutMs());
    expect(message).toMatch(/exited cleanly without reaching the capture server/);
    await expectCaptureTreeGone(fake);
  });

  it("after the spawned claude exits non-zero", async () => {
    const fake = await installFake("exit-error");
    const message = await site.run(readCaptureTimeoutMs());
    expect(message).toMatch(/exit code 3.*simulated claude failure/s);
    await expectCaptureTreeGone(fake);
  });

  it("after the capture times out", async () => {
    const fake = await installFake("hang");
    const message = await site.run(readCaptureTimeoutMs());
    expect(message).toMatch(/timed out/i);
    await expectCaptureTreeGone(fake);
  });

  it("after the capture times out and the child ignores SIGTERM (SIGKILL escalation)", async () => {
    const fake = await installFake("hang-ignore-sigterm");
    process.env[GRACE_ENV] = "0";
    const message = await site.run(readCaptureTimeoutMs());
    expect(message).toMatch(/timed out/i);
    await expectCaptureTreeGone(fake);
  });

  it("only escalates to SIGKILL after the configured grace (a SIGTERM-ignoring child survives the grace)", async () => {
    const fake = await installFake("hang-ignore-sigterm");
    process.env[GRACE_ENV] = String(GRACE_PROBE_MS);
    const timeoutMs = readCaptureTimeoutMs();
    const startedAt = Date.now();
    const message = await site.run(timeoutMs);
    const elapsedMs = Date.now() - startedAt;
    expect(message).toMatch(/timed out/i);
    // The child ignores SIGTERM, so only the SIGKILL after the grace can end
    // it: the helper cannot settle before timeout + grace.
    expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs + GRACE_PROBE_MS - GRACE_SLACK_MS);
    await expectCaptureTreeGone(fake);
  });
});

// The parent process is a real node process running the production capture
// site through tsx; the test ends it mid-capture and asserts the capture
// children died with it.
type ParentEnd = "exit" | "SIGTERM" | "SIGINT" | "SIGHUP";

async function runParentThenEnd(site: CaptureSite, end: ParentEnd): Promise<FakeClaude> {
  const fake = await installFake("hang");
  const scriptDir = await mkdtemp(join(tmpdir(), "kyoli-capture-parent-"));
  try {
    const scriptPath = join(scriptDir, "parent.mjs");
    const moduleUrl = new URL(`../src/${site.moduleFile}`, import.meta.url).href;
    await writeFile(
      scriptPath,
      `
import { existsSync, writeSync } from "node:fs";
import { join } from "node:path";
// Record every process.kill the capture cleanup issues, so a leak report shows
// whether the cleanup ran and what the OS answered.
const realKill = process.kill.bind(process);
process.kill = (pid, signal) => {
  try {
    const result = realKill(pid, signal);
    writeSync(2, \`kill(\${pid}, \${signal}) ok\\n\`);
    return result;
  } catch (error) {
    writeSync(2, \`kill(\${pid}, \${signal}) threw \${error.code}\\n\`);
    throw error;
  }
};
const mod = await import(${JSON.stringify(moduleUrl)});
void ${site.scriptCall}.catch(() => {});
if (process.env.PARENT_END === "exit") {
  const probe = setInterval(() => {
    const dir = process.env.${FAKE_CHILD_DIR_ENV};
    if (existsSync(join(dir, ${JSON.stringify(pidFileName("child", 1))})) && existsSync(join(dir, ${JSON.stringify(pidFileName("grandchild", 1))}))) {
      clearInterval(probe);
      process.exit(0);
    }
  }, 20);
}
`,
      "utf8",
    );
    const packageRoot = fileURLToPath(new URL("..", import.meta.url));
    const parent = spawn(process.execPath, ["--import", "tsx", scriptPath], {
      cwd: packageRoot,
      env: { ...process.env, PARENT_END: end },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let parentStderr = "";
    parent.stderr.on("data", (chunk: Buffer) => {
      parentStderr += chunk.toString("utf8");
    });

    try {
      const pids = await waitForChildTreePids(fake.dir);
      if (end !== "exit") parent.kill(end);
      const { code, signal } = await waitForProcessExit(parent, () => `the capture parent (stderr: ${parentStderr})`);
      if (end === "exit") {
        expect({ code, signal }, parentStderr).toEqual({ code: 0, signal: null });
      } else {
        // The cleanup handler must not swallow the signal: the parent still dies of it.
        expect({ code, signal }, parentStderr).toEqual({ code: null, signal: end });
      }
      try {
        await waitForPidGone(pids.child, "the spawned claude");
        await waitForPidGone(pids.grandchild, "the spawned claude's grandchild");
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}; the capture parent's stderr: ${parentStderr || "(empty)"}`);
      }
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
    }
    return fake;
  } finally {
    await rm(scriptDir, { recursive: true, force: true });
  }
}

describe.each(SITES)("$name reaps its capture child when the parent process ends mid-capture", (site) => {
  it.each(["exit", "SIGTERM", "SIGINT", "SIGHUP"] as const)("on parent %s", { timeout: TEST_TIMEOUT_MS }, async (end) => {
    const fake = await runParentThenEnd(site, end);
    const pids = await waitForChildTreePids(fake.dir);
    expect(isAlive(pids.child)).toBe(false);
    expect(isAlive(pids.grandchild)).toBe(false);
    killIfAlive(pids.child);
  });
});
