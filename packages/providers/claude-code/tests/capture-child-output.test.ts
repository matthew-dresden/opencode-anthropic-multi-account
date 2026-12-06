import { afterEach, describe, expect, it } from "vitest";
import { runCaptureChild, type CaptureChildOutput } from "../src/capture-child";
import { createFakeChild, disposeFakeChild, type FakeChild, type FakeChildRun } from "./helpers/fake-child-tree";

// runCaptureChild's output modes, against a real child (the shared fake child
// run through process.execPath): the default keeps a bounded stderr tail and
// ignores stdout (the claude capture sites); "full" returns both streams complete.

const TIMEOUT_MS = 60_000;
const STDERR_TAIL_CHARS = 4_000;
// Well past the tail on both streams.
const LARGE_CHARS = 100_000;

let fake: FakeChild | undefined;

afterEach(async () => {
  if (fake) await disposeFakeChild(fake);
  fake = undefined;
});

async function capture(run: FakeChildRun, output?: CaptureChildOutput) {
  const created = await createFakeChild({
    runs: [run],
    dirPrefix: "kyoli-fake-output-",
    fileName: "fake-output-child.js",
    executable: false,
  });
  fake = created;
  return await runCaptureChild({
    command: process.execPath,
    args: [created.binaryPath],
    cwd: created.dir,
    env: { ...process.env, ...created.env },
    timeoutMs: TIMEOUT_MS,
    output,
  });
}

describe("runCaptureChild output modes", { timeout: TIMEOUT_MS * 2 }, () => {
  it.each([undefined, "stderr-tail"] as const)("keeps only the last 4000 stderr characters and no stdout when output is %s", async (output) => {
    const stderr = `${"a".repeat(3_000)}${"b".repeat(3_000)}`;
    const outcome = await capture({ mode: "exit-clean", stdout: "ignored-stdout\n", stderr }, output);
    expect(outcome.code).toBe(0);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr.length).toBe(STDERR_TAIL_CHARS);
    expect(outcome.stderr).toBe(`${"a".repeat(STDERR_TAIL_CHARS - 3_000)}${"b".repeat(3_000)}`);
  });

  it("keeps a large stderr tail bounded in the default mode", async () => {
    const outcome = await capture({ mode: "exit-clean", stderr: "e".repeat(LARGE_CHARS) });
    expect(outcome.stderr.length).toBe(STDERR_TAIL_CHARS);
  });

  it('returns stdout and stderr complete and untruncated when output is "full"', async () => {
    const stdout = `${"o".repeat(LARGE_CHARS)}-end-of-stdout`;
    const stderr = `${"e".repeat(LARGE_CHARS)}-end-of-stderr`;
    const outcome = await capture({ mode: "exit-clean", stdout, stderr }, "full");
    expect(outcome.code).toBe(0);
    expect(outcome.stdout.length).toBe(stdout.length);
    expect(outcome.stderr.length).toBe(stderr.length);
    expect(outcome.stdout === stdout).toBe(true);
    expect(outcome.stderr === stderr).toBe(true);
  });
});
