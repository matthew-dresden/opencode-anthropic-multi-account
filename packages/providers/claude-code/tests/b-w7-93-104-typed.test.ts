import { mkdir, rm, writeFile, chmod } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  detectDrift,
  setFingerprintCaptureTestOverridesForTest,
} = await import("../src/fingerprint-capture");
const { findClaudeCodeBinary } = await import("../src/oauth-config");
const {
  detectCliVersion,
  resetDetectedVersionForTest,
  setCliVersionDetectionOverridesForTest,
  DEFAULT_CLI_VERSION,
} = await import("../src/cli-version");

const tempDirs: string[] = [];
const previousEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in previousEnv)) previousEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function mkdtempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setFingerprintCaptureTestOverridesForTest(null);
  setCliVersionDetectionOverridesForTest(null);
  resetDetectedVersionForTest();
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const key of Object.keys(previousEnv)) delete previousEnv[key];
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("B-W7-93: a failed claude --version probe never labels a fingerprint with the bundled version", () => {
  it("a probe failure reports unknown, not the bundled default", () => {
    setCliVersionDetectionOverridesForTest(() => {
      throw new Error("probe failed: claude not runnable");
    });
    const version = detectCliVersion();
    expect(version).not.toBe(DEFAULT_CLI_VERSION);
  });

  it("a successful probe still returns the detected version (unchanged)", () => {
    setCliVersionDetectionOverridesForTest(() => "2.1.250\n");
    const version = detectCliVersion();
    expect(version).toBe("2.1.250");
  });
});

describe("B-W7-94: a set-but-missing KYOLI_CLAUDE_CODE_PATH fails typed, never drops to PATH scan", () => {
  it("a set override pointing at nothing throws naming the variable and the path", () => {
    const missing = join(tmpdir(), `no-such-claude-${Date.now()}`);
    setEnv("KYOLI_CLAUDE_CODE_PATH", missing);
    expect(() => findClaudeCodeBinary()).toThrow(/KYOLI_CLAUDE_CODE_PATH/);
  });

  it("a set-and-existing override is honored (unchanged)", async () => {
    const dir = await mkdtempDir("bw794-ok-");
    const fake = join(dir, "claude");
    await writeFile(fake, "#!/bin/sh\nexit 0\n");
    setEnv("KYOLI_CLAUDE_CODE_PATH", fake);
    expect(findClaudeCodeBinary()).toBe(fake);
  });
});

describe("B-W7-95: a failed quarantine surfaces typed, never silently re-fails forever", () => {
  it("a corrupt cache that cannot be renamed fails the read typed", async () => {
    const dir = await mkdtempDir("bw795-");
    setEnv("OPENCODE_CONFIG_DIR", dir);
    setFingerprintCaptureTestOverridesForTest({ getConfigDir: () => dir });
    const cachePath = join(dir, "claude-code-fingerprint-cache.json");
    await writeFile(cachePath, "{ corrupt", "utf-8");
    const { quarantineCorruptCache } = (await import("../src/fingerprint-capture")) as {
      quarantineCorruptCache: (path: string) => void;
    };
    expect(() => quarantineCorruptCache(cachePath)).toThrow(/quarantine|corrupt/i);
  });
});

describe("B-W7-96: a chmod failure never hides a valid cached fingerprint", () => {
  it("a chmod failure on a valid cache serves the cached data or fails typed - never a silent bundled swap", async () => {
    const dir = await mkdtempDir("bw796-");
    setEnv("OPENCODE_CONFIG_DIR", dir);
    setFingerprintCaptureTestOverridesForTest({ getConfigDir: () => dir });
    const cachePath = join(dir, "claude-code-fingerprint-cache.json");
    await writeFile(cachePath, JSON.stringify({
      _schemaVersion: 1,
      cc_version: "9.9.9-cached-canary",
      system: [],
      tools: [],
    }), "utf-8");
    await chmod(dir, 0o500);
    try {
      const template = await import("../src/fingerprint-capture").then((m) => m.loadTemplate());
      // Either the cached data is served despite the chmod failure, or the
      // failure is typed - a bare bundled fallback swap is the defect.
      if (template.cc_version !== "9.9.9-cached-canary") {
        expect(String((template as { source?: string }).source ?? "")).toMatch(/typed|chmod/i);
      }
    } catch (error) {
      expect(String(error)).toMatch(/chmod|permission|unreadable/i);
    } finally {
      await chmod(dir, 0o700);
    }
  });
});

describe("B-W7-97: a probe failure is never reported as drifted:false-unknown", () => {
  it("detectDrift marks a failed probe as unknown-drift state, not clean", () => {
    setCliVersionDetectionOverridesForTest(() => {
      throw new Error("probe failed: claude not runnable");
    });
    const result = detectDrift({ _schemaVersion: 1, cc_version: "2.1.137", system: [], tools: [] } as never);
    expect(result.drifted).toBe(false);
    expect(result.message).toMatch(/probe failed/i);
    expect((result as { driftKnown?: boolean }).driftKnown).toBe(false);
  });

  it("a real version match still reports driftKnown true (unchanged)", () => {
    const result = detectDrift({ _schemaVersion: 1, cc_version: "2.1.137", system: [], tools: [] } as never, "2.1.137");
    expect(result.drifted).toBe(false);
    expect((result as { driftKnown?: boolean }).driftKnown).toBe(true);
  });
});

describe("B-W7-98: an unseeded CLI version never ships a random CCH header", () => {
  it("randomCch is retired from the request path", async () => {
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(join(__dirname, "..", "src", "index.ts"), "utf8");
    expect(src).not.toMatch(/randomCch/);
  });
});

describe("B-W7-99: a corrupt ~/.claude.json never yields a per-restart random identity", () => {
  it("a corrupt identity file fails typed instead of an empty identity", async () => {
    const { corruptIdentityReadError } = await import("../src/identity");
    const error = corruptIdentityReadError(join(tmpdir(), "claude.json"), new SyntaxError("bad json"));
    expect(String((error as Error).message)).toMatch(/claude\.json|identity/i);
  });
});

describe("B-W7-100: missing bundled-identity fields fail typed at load, never fabricate per request", () => {
  it("the validator rejects a metadata object missing ccVersion", async () => {
    const { validateBundledFingerprintIdentity } = await import("../src/fingerprint-template");
    expect(() =>
      validateBundledFingerprintIdentity({
        agentIdentity: "You are a Claude agent",
        systemPrompt: "You are an interactive agent",
        headerValues: { "user-agent": "claude-cli/2.1.137" },
      }),
    ).toThrow(/client-identity/);
  });

  it("the validator rejects a metadata object missing the user-agent", async () => {
    const { validateBundledFingerprintIdentity } = await import("../src/fingerprint-template");
    expect(() =>
      validateBundledFingerprintIdentity({
        ccVersion: "2.1.137",
        agentIdentity: "You are a Claude agent",
        systemPrompt: "You are an interactive agent",
        headerValues: {},
      }),
    ).toThrow(/user-agent/);
  });

  it("the complete metadata passes (the shipped asset is complete)", async () => {
    const { validateBundledFingerprintIdentity } = await import("../src/fingerprint-template");
    expect(() =>
      validateBundledFingerprintIdentity({
        ccVersion: "2.1.137",
        agentIdentity: "You are a Claude agent",
        systemPrompt: "You are an interactive agent",
        headerValues: { "user-agent": "claude-cli/2.1.137" },
      }),
    ).not.toThrow();
  });
});
