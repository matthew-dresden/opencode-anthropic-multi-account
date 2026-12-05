import { afterEach, describe, expect, test, vi } from "vitest";
import {
  enumerateCCCandidates,
  findCCBinary,
  resetOAuthConfigDetectionForTest,
  setOAuthConfigDetectionOverridesForTest,
} from "../../src/claude-code/oauth-config/detect";

const originalAnthropicCcPath = process.env.ANTHROPIC_CC_PATH;
const originalPath = process.env.PATH;

function restoreEnv(): void {
  if (originalAnthropicCcPath === undefined) {
    delete process.env.ANTHROPIC_CC_PATH;
  } else {
    process.env.ANTHROPIC_CC_PATH = originalAnthropicCcPath;
  }

  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
}

function createExistsSync(paths: string[]): (path: string) => boolean {
  const knownPaths = new Set(paths.map((path) => path.toLowerCase()));
  return (path) => knownPaths.has(path.toLowerCase());
}

afterEach(() => {
  resetOAuthConfigDetectionForTest();
  restoreEnv();
  vi.restoreAllMocks();
});

describe("findCCBinary", () => {
  test("returns null when PATH is empty and no candidates exist", () => {
    setOAuthConfigDetectionOverridesForTest({
      existsSync: () => false,
      pathEnv: "",
      platform: () => "darwin",
    });

    expect(enumerateCCCandidates()).toEqual([]);
    expect(findCCBinary()).toBeNull();
  });

  test("fast-path returns a single unix candidate without probing", () => {
    const execFileSync = vi.fn();
    const candidate = "/tmp/claude-a/claude";

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([candidate]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/claude-a",
      platform: () => "darwin",
    });

    expect(enumerateCCCandidates()).toEqual([candidate]);
    expect(findCCBinary()).toBe(candidate);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  test("returns the absolute path for a single candidate", () => {
    const candidate = "/tmp/claude-b/claude";

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([candidate]),
      pathEnv: "/tmp/claude-b",
      platform: () => "darwin",
    });

    expect(findCCBinary()).toBe(candidate);
  });

  test("preserves PATH order when multiple unix candidates exist", () => {
    const first = "/tmp/claude-c/claude";
    const second = "/tmp/claude-d/claude";

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([first, second]),
      pathEnv: "/tmp/claude-c:/tmp/claude-d",
      platform: () => "darwin",
    });

    expect(enumerateCCCandidates()).toEqual([first, second]);
  });

  test("deduplicates duplicate PATH entries", () => {
    const candidate = "/tmp/claude-e/claude";

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([candidate]),
      pathEnv: "/tmp/claude-e:/tmp/claude-e",
      platform: () => "darwin",
    });

    expect(enumerateCCCandidates()).toEqual([candidate]);
  });

  test("orders windows same-dir candidates with .exe before .cmd", () => {
    const exe = "C:/tools/claude.exe";
    const cmd = "C:/tools/claude.cmd";

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([exe, cmd]),
      pathEnv: "C:/tools",
      platform: () => "win32",
    });

    expect(enumerateCCCandidates()).toEqual([exe, cmd]);
  });

  test("picks the newest candidate across windows PATH entries", () => {
    const oldCmd = "C:/old/claude.cmd";
    const newExe = "C:/new/claude.exe";
    const execFileSync = vi.fn((binPath: string) => {
      if (binPath === oldCmd) {
        return "claude 2.1.117\n";
      }
      if (binPath === newExe) {
        return "claude 2.1.118\n";
      }
      throw new Error(`unexpected binary ${binPath}`);
    });

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([oldCmd, newExe]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "C:/old;C:/new",
      platform: () => "win32",
    });

    expect(findCCBinary()).toBe(newExe);
  });

  test("prefers ANTHROPIC_CC_PATH override without probing or enumeration", () => {
    const overridePath = "/tmp/override/claude";
    const execFileSync = vi.fn();
    process.env.ANTHROPIC_CC_PATH = overridePath;

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([overridePath]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/ignored",
      platform: () => "darwin",
    });

    expect(findCCBinary()).toBe(overridePath);
    expect(execFileSync).not.toHaveBeenCalled();
  });
});

describe("B-W7-126: version probe failures and the all-probes-failed demotion fail loud", () => {
  function loggedLines(spy: ReturnType<typeof vi.spyOn>): string {
    return spy.mock.calls.map((call: unknown[]) => call.map((part: unknown) => String(part)).join(" ")).join("\n");
  }

  test("a failing probe names the candidate and the cause; the healthy candidate still wins and is not implicated", () => {
    const failing = "/tmp/bw7126-fail/claude";
    const working = "/tmp/bw7126-work/claude";
    const execFileSync = vi.fn((binPath: string) => {
      if (binPath === working) {
        return "3.0.0\n";
      }
      throw Object.assign(new Error("spawn failed"), { code: "EACCES" });
    });

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([failing, working]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/bw7126-fail:/tmp/bw7126-work",
      platform: () => "darwin",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(findCCBinary()).toBe(working);

    const logged = loggedLines(errorSpy);
    expect(logged).toContain(failing);
    expect(logged).toContain("EACCES");
    expect(logged).toMatch(/version probe failed/i);
    expect(logged).not.toContain(working);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  test("all probes failing demotes to the first candidate, loudly, and the pick is unchanged", () => {
    const first = "/tmp/bw7126-a/claude";
    const second = "/tmp/bw7126-b/claude";
    const execFileSync = vi.fn(() => {
      throw Object.assign(new Error("spawn failed"), { code: "EACCES" });
    });

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([first, second]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/bw7126-a:/tmp/bw7126-b",
      platform: () => "darwin",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(findCCBinary()).toBe(first);

    const logged = loggedLines(errorSpy);
    expect(logged).toMatch(/all claude version probes failed/i);
    expect(logged).toContain(first);
    expect(logged).toContain(second);
  });

  test("healthy probes stay silent", () => {
    const older = "/tmp/bw7126-old/claude";
    const newer = "/tmp/bw7126-new/claude";
    const execFileSync = vi.fn((binPath: string) => {
      if (binPath === older) {
        return "1.0.0\n";
      }
      if (binPath === newer) {
        return "2.0.0\n";
      }
      throw new Error(`unexpected binary ${binPath}`);
    });

    setOAuthConfigDetectionOverridesForTest({
      existsSync: createExistsSync([older, newer]),
      execFileSync: execFileSync as unknown as typeof import("node:child_process").execFileSync,
      pathEnv: "/tmp/bw7126-old:/tmp/bw7126-new",
      platform: () => "darwin",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(findCCBinary()).toBe(newer);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
