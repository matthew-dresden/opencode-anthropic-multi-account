import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAPTURE_KILL_GRACE_ENV, CaptureChildError } from "@kyoli-gam/provider-claude-code/capture-child";
import { readAllPublishedPids } from "../../providers/claude-code/tests/helpers/process-liveness";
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
// 3 + 3 + 4 + 2 = 12 UTF-8 bytes per repeat, so ~1.2 MB of output.
const MULTIBYTE_REPEATS = 100_000;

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

  it("keeps multi-byte characters intact when the output spans many pipe chunks", async () => {
    // 3-byte and 4-byte characters, > 1 MB: far past one pipe read (64 KiB), so
    // chunk boundaries fall inside characters. Decoding each chunk on its own
    // would turn those into U+FFFD; decoding through the stream must not.
    const text = "日✓😀é".repeat(MULTIBYTE_REPEATS);
    const fake = await harness.install([{ mode: "exit-clean", stdout: text, stderr: text }]);
    const result = await run(fake.binaryPath, settleMs());
    expect(result.stdout.length).toBe(text.length);
    expect(result.stdout.includes("\uFFFD")).toBe(false);
    expect(result.stdout === text).toBe(true);
    expect(result.stderr === text).toBe(true);
  });

  it("rejects a child killed by a signal with the signal message and its captured output", async () => {
    const fake = await harness.install([{ mode: "die-by-sigkill", stdout: "last-words\n" }]);
    const error = await expectExecFileError(run(fake.binaryPath, settleMs()));
    expect(error.message).toBe(`Command failed with signal SIGKILL: ${fake.binaryPath} --flag value`);
    expect({ stdout: error.stdout, stderr: error.stderr }).toEqual({ stdout: "last-words\n", stderr: "" });
    await expectInvocationTreeGone(fake);
  });

  it("runs the child in the requested working directory", async () => {
    const fake = await harness.install([{ mode: "exit-clean", cwdFiles: { "marker.txt": "here" } }]);
    await run(fake.binaryPath, settleMs());
    expect(await readFile(join(cwd, "marker.txt"), "utf8")).toBe("here");
  });
});

describe("execFileWithTimeout with a malformed kill-grace env", { timeout: TEST_TIMEOUT_MS }, () => {
  let savedGrace: string | undefined;

  beforeEach(() => {
    savedGrace = process.env[CAPTURE_KILL_GRACE_ENV];
  });

  afterEach(() => {
    if (savedGrace === undefined) delete process.env[CAPTURE_KILL_GRACE_ENV];
    else process.env[CAPTURE_KILL_GRACE_ENV] = savedGrace;
  });

  it.each(["abc", "", "-1", "1.5", "2147483648"])(
    "fails typed before any child is spawned for %j",
    async (malformed) => {
      const fake = await harness.install([{ mode: "exit-clean", stdout: "must-not-run\n" }]);
      process.env[CAPTURE_KILL_GRACE_ENV] = malformed;
      const error = await expectExecFileError(run(fake.binaryPath, settleMs()));
      expect(error.cause).toBeInstanceOf(CaptureChildError);
      expect(error.message).toContain(CAPTURE_KILL_GRACE_ENV);
      expect(error.message).toContain(`"${malformed}"`);
      expect({ stdout: error.stdout, stderr: error.stderr }).toEqual({ stdout: "", stderr: "" });
      expect(await readAllPublishedPids(fake.dir)).toEqual([]);
    },
  );

  it("accepts the documented range, including zero", async () => {
    const fake = await harness.install([{ mode: "exit-clean", stdout: "ran\n" }]);
    process.env[CAPTURE_KILL_GRACE_ENV] = "0";
    await expect(run(fake.binaryPath, settleMs())).resolves.toEqual({ stdout: "ran\n", stderr: "" });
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
