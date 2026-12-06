import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecFileError, execFileWithTimeout, readExecErrorOutput } from "../src/exec-file";
import { createFakeChildHarness, expectInvocationTreeGone, readTimeoutMs } from "./helpers/exec-child-harness";

// The shared spawn helper itself, against real child processes. The call-site
// behaviour (opencode / codex smoke) is pinned in exec-file-reaping.test.ts.

const HANG_TIMEOUT_ENV = "KYOLI_TEST_EXEC_HANG_TIMEOUT_MS";
const SETTLE_TIMEOUT_ENV = "KYOLI_TEST_EXEC_SETTLE_TIMEOUT_MS";
const DEFAULT_HANG_TIMEOUT_MS = 4_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 120_000;
// Well past the claude capture's 4000-character stderr tail, on both streams.
const LARGE_OUTPUT_CHARS = 250_000;
// Linux rejects a spawn with E2BIG when a single environment (or argv) string
// exceeds MAX_ARG_STRLEN (131072 bytes); macOS has no such cap, so an oversized
// value passes locally and fails only in CI. The fake child therefore must
// never carry its run spec through the environment: every value in the env it
// hands the child stays far below that cap.
const ENV_VALUE_LIMIT_CHARS = 4_096;

const harness = createFakeChildHarness();
let cwd: string;

beforeEach(async () => {
  harness.begin();
  cwd = await mkdtemp(join(tmpdir(), "kyoli-exec-file-"));
});

afterEach(async () => {
  await harness.end();
  await rm(cwd, { recursive: true, force: true });
});

const run = (command: string, timeout: number) =>
  execFileWithTimeout(command, ["--flag", "value"], { cwd, timeout, env: process.env });
const settleMs = (): number => readTimeoutMs(SETTLE_TIMEOUT_ENV, DEFAULT_SETTLE_TIMEOUT_MS);
const hangMs = (): number => readTimeoutMs(HANG_TIMEOUT_ENV, DEFAULT_HANG_TIMEOUT_MS);

async function expectExecFileError(promise: Promise<unknown>): Promise<ExecFileError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ExecFileError);
    return error as ExecFileError;
  }
  throw new Error("expected the call to reject with an ExecFileError, but it resolved");
}

describe("execFileWithTimeout", { timeout: TEST_TIMEOUT_MS }, () => {
  it("resolves with the child's captured stdout and stderr on a clean exit", async () => {
    const fake = await harness.install([{ mode: "exit-clean", stdout: "out-line\n", stderr: "err-line\n" }]);
    await expect(run(fake.binaryPath, settleMs())).resolves.toEqual({ stdout: "out-line\n", stderr: "err-line\n" });
    await expectInvocationTreeGone(fake);
  });

  it("rejects a non-zero exit with the code message and the captured output on the error", async () => {
    const fake = await harness.install([{ mode: "exit-error", stdout: "out-line\n", stderr: "err-line\n" }]);
    const error = await expectExecFileError(run(fake.binaryPath, settleMs()));
    expect(error.name).toBe("ExecFileError");
    expect(error.message).toBe(`Command failed with code 3: ${fake.binaryPath} --flag value`);
    expect({ stdout: error.stdout, stderr: error.stderr }).toEqual({ stdout: "out-line\n", stderr: "err-line\n" });
    await expectInvocationTreeGone(fake);
  });

  it("rejects a timeout with the timeout message and the output captured so far", async () => {
    const fake = await harness.install([{ mode: "hang", stdout: "before-hang\n", stderr: "warn-before-hang\n" }]);
    const timeout = hangMs();
    const error = await expectExecFileError(run(fake.binaryPath, timeout));
    expect(error.message).toBe(`Command timed out after ${timeout}ms: ${fake.binaryPath} --flag value`);
    expect({ stdout: error.stdout, stderr: error.stderr }).toEqual({ stdout: "before-hang\n", stderr: "warn-before-hang\n" });
    await expectInvocationTreeGone(fake);
  });

  it("rejects with the spawn error's message and empty output when the binary does not exist", async () => {
    const missing = join(cwd, "no-such-binary");
    const error = await expectExecFileError(run(missing, settleMs()));
    expect(error.message).toContain("ENOENT");
    expect(error.message).toContain(missing);
    expect({ stdout: error.stdout, stderr: error.stderr }).toEqual({ stdout: "", stderr: "" });
  });

  it("returns large output on both streams complete and untruncated", async () => {
    const stdout = "o".repeat(LARGE_OUTPUT_CHARS);
    const stderr = "e".repeat(LARGE_OUTPUT_CHARS);
    const fake = await harness.install([{ mode: "exit-clean", stdout, stderr }]);
    const result = await run(fake.binaryPath, settleMs());
    expect(result.stdout.length).toBe(LARGE_OUTPUT_CHARS);
    expect(result.stderr.length).toBe(LARGE_OUTPUT_CHARS);
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe(stderr);
    await expectInvocationTreeGone(fake);
  });

  it("keeps large run specs out of the environment the fake child inherits", async () => {
    const fake = await harness.install([
      { mode: "exit-clean", stdout: "o".repeat(LARGE_OUTPUT_CHARS), stderr: "e".repeat(LARGE_OUTPUT_CHARS) },
    ]);
    const oversized = Object.entries(fake.env).filter(([, value]) => value.length >= ENV_VALUE_LIMIT_CHARS);
    expect(oversized.map(([name, value]) => `${name} (${value.length} chars)`)).toEqual([]);
  });

  it("keeps multi-byte characters intact in the captured output", async () => {
    const text = "héllo wörld ✓ 日本語\n".repeat(2_000);
    const fake = await harness.install([{ mode: "exit-clean", stdout: text }]);
    const result = await run(fake.binaryPath, settleMs());
    expect(result.stdout).toBe(text);
  });

  it("runs the child in the requested working directory", async () => {
    const fake = await harness.install([{ mode: "exit-clean", cwdFiles: { "marker.txt": "here" } }]);
    await run(fake.binaryPath, settleMs());
    expect(await readFile(join(cwd, "marker.txt"), "utf8")).toBe("here");
  });
});

describe("readExecErrorOutput", () => {
  it("joins the message, stdout and stderr of an ExecFileError, skipping empty parts", () => {
    expect(readExecErrorOutput(new ExecFileError("boom", "out", "err"))).toBe("boom\nout\nerr");
    expect(readExecErrorOutput(new ExecFileError("boom", "", "err"))).toBe("boom\nerr");
  });

  it("returns the message of a plain Error and undefined for a value with no output", () => {
    expect(readExecErrorOutput(new Error("plain"))).toBe("plain");
    expect(readExecErrorOutput(undefined)).toBeUndefined();
    expect(readExecErrorOutput("a string")).toBeUndefined();
  });

  it("reads the message of the error execFileWithTimeout rejects with", async () => {
    const missing = join(cwd, "still-no-such-binary");
    const error = await expectExecFileError(run(missing, settleMs()));
    expect(readExecErrorOutput(error)).toBe(error.message);
  });
});
