import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  detectOAuthConfig,
  findCCBinary,
  setOAuthConfigDetectionOverridesForTest,
  resetOAuthConfigDetectionForTest,
} = await import("../../src/claude-code/oauth-config/detect");

const tempDirs: string[] = [];
const previousEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in previousEnv)) previousEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function loggedLines(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => call.map((part: unknown) => String(part)).join(" ")).join("\n");
}

afterEach(async () => {
  setOAuthConfigDetectionOverridesForTest(null);
  resetOAuthConfigDetectionForTest();
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const key of Object.keys(previousEnv)) delete previousEnv[key];
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("B-W7-16: a set-but-missing ANTHROPIC_CC_PATH fails typed, never falls through to auto-detection", () => {
  it("a set ANTHROPIC_CC_PATH pointing at nothing throws naming the variable and the path", () => {
    const missing = join(tmpdir(), `no-such-cc-${Date.now()}`);
    setEnv("ANTHROPIC_CC_PATH", missing);
    expect(() => findCCBinary()).toThrow(/ANTHROPIC_CC_PATH/);
    expect(() => findCCBinary()).toThrow(/does not exist/);
  });

  it("a set ANTHROPIC_CC_PATH pointing at an existing file is honored (unchanged)", () => {
    return (async () => {
      const dir = await mkdtemp(join(tmpdir(), "bw716-cc-"));
      tempDirs.push(dir);
      const fake = join(dir, "claude");
      await writeFile(fake, "#!/bin/sh\nexit 0\n");
      setEnv("ANTHROPIC_CC_PATH", fake);
      expect(findCCBinary()).toBe(fake);
    })();
  });

  it("an unset ANTHROPIC_CC_PATH still auto-detects (unchanged)", () => {
    setEnv("ANTHROPIC_CC_PATH", undefined);
    const result = findCCBinary();
    expect(result === null || typeof result === "string").toBe(true);
  });
});

describe("B-W7-15: an unreadable or malformed override fails typed, never conflates with absent", () => {
  it("a malformed override file fails the detection typed, naming the path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bw715-override-"));
    tempDirs.push(dir);
    const overridePath = join(dir, "oauth-override.json");
    await writeFile(overridePath, "{ this is not valid json");
    setEnv("ANTHROPIC_MULTI_ACCOUNT_OAUTH_OVERRIDE_PATH", overridePath);
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });

    await expect(detectOAuthConfig()).rejects.toThrow(/override.*not valid JSON|override.*unreadable/i);
  });

  it("a valid override is still applied with source override (unchanged)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bw715-override-ok-"));
    tempDirs.push(dir);
    const overridePath = join(dir, "oauth-override.json");
    await writeFile(overridePath, JSON.stringify({ clientId: "9d1c8f6e-2b47-4f3a-9c55-1e2d3a4b5c6d" }));
    setEnv("ANTHROPIC_MULTI_ACCOUNT_OAUTH_OVERRIDE_PATH", overridePath);
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });

    const config = await detectOAuthConfig();
    expect(config.source).toBe("override");
    expect(config.clientId).toBe("9d1c8f6e-2b47-4f3a-9c55-1e2d3a4b5c6d");
  });
});

describe("B-W7-14: a detection failure fails typed, never silently swaps in the prod fallback", () => {
  it("a binary read failure during detection rejects typed instead of returning the fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bw714-"));
    tempDirs.push(dir);
    const fakeBinary = join(dir, "claude");
    await writeFile(fakeBinary, "pretend binary");
    setOAuthConfigDetectionOverridesForTest({
      findCCBinary: () => fakeBinary,
      readBinaryFile: async () => {
        throw new Error("disk gone");
      },
    });

    await expect(detectOAuthConfig()).rejects.toThrow(/detection failed|disk gone/i);
  });

  it("no claude binary stays a legitimate fallback resolution (the availability path, unchanged)", async () => {
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
    const config = await detectOAuthConfig();
    expect(config.source).toBe("fallback");
  });

  it("a failed detection does not memoize: after the cause clears, the next call succeeds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bw714-memo-"));
    tempDirs.push(dir);
    const fakeBinary = join(dir, "claude");
    await writeFile(fakeBinary, "pretend binary");
    setOAuthConfigDetectionOverridesForTest({
      findCCBinary: () => fakeBinary,
      readBinaryFile: async () => {
        throw new Error("transient read failure");
      },
    });
    await expect(detectOAuthConfig()).rejects.toThrow(/transient read failure/);

    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
    const config = await detectOAuthConfig();
    expect(config.source).toBe("fallback");
  });
});

describe("B-W7-119: the oauth fallback chain names its source", () => {
  const fixturePath = "../../src/fixtures/defaults/cc-derived-defaults.json";

  it("no configured source lands on the hardcoded oauth defaults, loudly", async () => {
    vi.doMock(fixturePath, () => ({ default: {} }));
    vi.resetModules();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const detect = await import("../../src/claude-code/oauth-config/detect");

      expect(detect.FALLBACK.clientId).toBe("9d1c250a-e61b-44d9-88ed-5944d1962f5e");
      expect(detect.FALLBACK.authorizeUrl).toBe("https://claude.ai/oauth/authorize");
      expect(detect.FALLBACK.tokenUrl).toBe("https://platform.claude.com/v1/oauth/token");
      expect(detect.FALLBACK.scopes).toBe("org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload");
      expect(detect.FALLBACK.baseApiUrl).toBe("https://api.anthropic.com");

      const logged = loggedLines(errorSpy);
      expect(logged).toMatch(/hardcoded fallback/);
      expect(logged).toMatch(/no configured source/);
      for (const field of ["clientId", "authorizeUrl", "tokenUrl", "scopes", "baseApiUrl"]) {
        expect(logged).toContain(field);
      }
    } finally {
      errorSpy.mockRestore();
      vi.doUnmock(fixturePath);
      vi.resetModules();
    }
  });

  it("the configured defaults supply the values without a hardcoded-fallback warn", async () => {
    vi.resetModules();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const detect = await import("../../src/claude-code/oauth-config/detect");

      expect(detect.FALLBACK.clientId).toBe("9d1c250a-e61b-44d9-88ed-5944d1962f5e");
      expect(detect.FALLBACK.scopes).toBe("org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload");
      expect(loggedLines(errorSpy)).not.toMatch(/hardcoded fallback/);
    } finally {
      errorSpy.mockRestore();
      vi.resetModules();
    }
  });
});
