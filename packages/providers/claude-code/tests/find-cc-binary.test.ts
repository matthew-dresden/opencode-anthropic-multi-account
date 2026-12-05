import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  findClaudeCodeBinary,
  probeClaudeVersion,
  setClaudeCodeBinaryDetectionOverridesForTest,
} from "../src/oauth-config";

/**
 * Failure-path regression guards for the claude binary detection.
 *
 * The happy-path ordering (PATH order, dedupe, the newest-version pick) is
 * pinned by the sibling package's find-cc-binary suite; here the probe
 * failure paths are pinned: a failed `claude --version` probe used to
 * vanish into an undefined with no trace (B-W7-135), and an all-probes-
 * failed demotion to the first candidate used to be silent (B-W7-126
 * duplicate). The picks stay - the fallback behavior is unchanged - but
 * both now name the candidate and the cause on the error channel.
 */

const originalPath = process.env.PATH;
const originalKyoliPath = process.env.KYOLI_CLAUDE_CODE_PATH;

function restoreEnv(): void {
  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
  if (originalKyoliPath === undefined) {
    delete process.env.KYOLI_CLAUDE_CODE_PATH;
  } else {
    process.env.KYOLI_CLAUDE_CODE_PATH = originalKyoliPath;
  }
}

function createExistsSync(paths: string[]): (path: string) => boolean {
  const knownPaths = new Set(paths);
  return (path) => knownPaths.has(path);
}

function loggedLines(spy: MockInstance<typeof console.error>): string {
  return spy.mock.calls.map((call) => call.map((part) => String(part)).join(" ")).join("\n");
}

afterEach(() => {
  setClaudeCodeBinaryDetectionOverridesForTest(null);
  restoreEnv();
  vi.restoreAllMocks();
});

describe("findClaudeCodeBinary failure paths", () => {
  it("pins the existing posture: the newest probed candidate wins", () => {
    const older = "/tmp/kyoli-bw7135-old/claude";
    const newer = "/tmp/kyoli-bw7135-new/claude";
    const execFileSync = vi.fn((binPath: string) => {
      if (binPath === older) return "1.0.0\n";
      if (binPath === newer) return "2.0.0\n";
      throw new Error(`unexpected binary ${binPath}`);
    });
    setClaudeCodeBinaryDetectionOverridesForTest({
      existsSync: createExistsSync([older, newer]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/kyoli-bw7135-old:/tmp/kyoli-bw7135-new",
      platform: () => "darwin",
    });

    expect(findClaudeCodeBinary()).toBe(newer);
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });

  it("pins the existing posture: a single candidate returns without probing", () => {
    const only = "/tmp/kyoli-bw7135-only/claude";
    const execFileSync = vi.fn();
    setClaudeCodeBinaryDetectionOverridesForTest({
      existsSync: createExistsSync([only]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/kyoli-bw7135-only",
      platform: () => "darwin",
    });

    expect(findClaudeCodeBinary()).toBe(only);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("a failing version probe names the candidate and the cause on the error channel (B-W7-135)", () => {
    const failing = "/tmp/kyoli-bw7135-fail/claude";
    const working = "/tmp/kyoli-bw7135-work/claude";
    const execFileSync = vi.fn((binPath: string) => {
      if (binPath === working) return "3.0.0\n";
      throw Object.assign(new Error("spawn failed"), { code: "EACCES" });
    });
    setClaudeCodeBinaryDetectionOverridesForTest({
      existsSync: createExistsSync([failing, working]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/kyoli-bw7135-fail:/tmp/kyoli-bw7135-work",
      platform: () => "darwin",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // The newest-pick posture is unchanged: the failing candidate demotes to
    // unversioned and the working one wins.
    expect(findClaudeCodeBinary()).toBe(working);

    const logged = loggedLines(errorSpy);
    expect(logged).toContain(failing);
    expect(logged).toContain("EACCES");
    expect(logged).toMatch(/version probe failed/i);
    // The healthy candidate must not be implicated.
    expect(logged).not.toContain(working);
    // Exactly the one failing probe announced itself (no demotion warn).
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("all probes failing demotes to the first candidate, loudly (B-W7-126 duplicate)", () => {
    const first = "/tmp/kyoli-bw7126-a/claude";
    const second = "/tmp/kyoli-bw7126-b/claude";
    const execFileSync = vi.fn(() => {
      throw Object.assign(new Error("spawn failed"), { code: "EACCES" });
    });
    setClaudeCodeBinaryDetectionOverridesForTest({
      existsSync: createExistsSync([first, second]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/kyoli-bw7126-a:/tmp/kyoli-bw7126-b",
      platform: () => "darwin",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // The pick stays (first candidate), but the demotion is no longer silent.
    expect(findClaudeCodeBinary()).toBe(first);

    const logged = loggedLines(errorSpy);
    expect(logged).toMatch(/all claude version probes failed/i);
    expect(logged).toMatch(/defaulting to the first candidate/i);
    expect(logged).toContain(first);
    expect(logged).toContain(second);
  });

  it("probeClaudeVersion surfaces a failing probe with the candidate and cause (B-W7-135)", () => {
    const candidate = "/tmp/kyoli-bw7135-direct/claude";
    const execFileSync = vi.fn(() => {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    });
    setClaudeCodeBinaryDetectionOverridesForTest({
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      platform: () => "darwin",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(probeClaudeVersion(candidate)).toBeUndefined();

    const logged = loggedLines(errorSpy);
    expect(logged).toContain(candidate);
    expect(logged).toContain("ENOENT");
  });
});
