import { mkdir, chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

const {
  captureLiveTemplateAsync,
  loadTemplate,
  refreshLiveFingerprintAsync,
  setFingerprintCaptureTestOverridesForTest,
} = await import("../src/fingerprint-capture");
const bundledFingerprintModule = await import("../src/fingerprint-data");
const template = bundledFingerprintModule.default as unknown as {
  _version: number;
  _schemaVersion?: number;
  _captured: string;
  _source: string;
  agent_identity: string;
  system_prompt: string;
  tools: Array<Record<string, unknown>>;
  tool_names: string[];
  cc_version?: string;
};

const tempDirs: string[] = [];

afterEach(async () => {
  setFingerprintCaptureTestOverridesForTest(null);
  delete process.env.KYOLI_CLAUDE_CODE_PATH;
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

async function installFakeClaude(dir: string, script: string): Promise<void> {
  const fake = join(dir, "fake-claude.js");
  await writeFile(fake, script, "utf-8");
  process.env.KYOLI_CLAUDE_CODE_PATH = fake;
}

describe("B-W7-08: the capture spawn is typed - exit code and stderr are read, never swallowed", () => {
  it("a spawned claude that exits non-zero fails the capture typed, naming the exit code and the stderr", async () => {
    const dir = await makeTempDir("bw708-exit1");
    await installFakeClaude(
      dir,
      "console.error('simulated claude failure: provider unreachable');\nprocess.exit(1);\n",
    );
    try {
      await expect(captureLiveTemplateAsync(5_000)).rejects.toThrow(
        /exit code 1.*simulated claude failure/s,
      );
    } finally {
      delete process.env.KYOLI_CLAUDE_CODE_PATH;
    }
  });

  it("a spawned claude killed by the capture timeout fails typed (the timeout is loud)", async () => {
    const dir = await makeTempDir("bw708-timeout");
    await installFakeClaude(
      dir,
      "setInterval(() => {}, 10_000);\n",
    );
    try {
      await expect(captureLiveTemplateAsync(600)).rejects.toThrow(/timed out/i);
    } finally {
      delete process.env.KYOLI_CLAUDE_CODE_PATH;
    }
  });

  it("a claude that exits cleanly but never reaches the capture server fails typed (the silent-stale case)", async () => {
    const dir = await makeTempDir("bw708-never-reached");
    await installFakeClaude(dir, "process.exit(0);\n");
    try {
      await expect(captureLiveTemplateAsync(5_000)).rejects.toThrow(
        /exited cleanly without reaching the capture server/i,
      );
    } finally {
      delete process.env.KYOLI_CLAUDE_CODE_PATH;
    }
  });

  it("no claude binary stays a legitimate null (the availability probe, not a failure)", async () => {
    setFingerprintCaptureTestOverridesForTest({ findClaudeBinary: () => null });
    await expect(captureLiveTemplateAsync(1_000)).resolves.toBeNull();
  });

  it("refreshLiveFingerprintAsync propagates a capture process failure typed instead of returning null", async () => {
    const dir = await makeTempDir("bw708-refresh");
    await installFakeClaude(
      dir,
      "console.error('boom: keychain locked');\nprocess.exit(3);\n",
    );
    try {
      await expect(refreshLiveFingerprintAsync({ timeoutMs: 5_000 })).rejects.toThrow(
        /exit code 3.*keychain locked/s,
      );
    } finally {
      delete process.env.KYOLI_CLAUDE_CODE_PATH;
    }
  });
});

describe("B-W7-95: a quarantine failure fails typed - a corrupt cache never re-fails silently forever", () => {
  it("an unquarantinable corrupt cache rejects typed naming the path instead of returning null forever", async () => {
    const dir = await makeTempDir("bw795-quarantine");
    await writeFile(join(dir, "fingerprint-cache.json"), "{ not json at all", "utf-8");
    await chmod(dir, 0o500);
    setFingerprintCaptureTestOverridesForTest({ getConfigDir: () => dir });
    try {
      let caught: Error | undefined;
      try {
        loadTemplate();
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }

      expect(caught?.name).toBe("FingerprintCacheQuarantineError");
      expect(caught?.message).toContain(join(dir, "fingerprint-cache.json"));
      expect((caught as unknown as { cause?: unknown })?.cause).toBeDefined();
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it("a quarantinable corrupt cache still falls back to bundled silently (the healthy posture is unchanged)", async () => {
    const dir = await makeTempDir("bw795-quarantine-ok");
    await writeFile(join(dir, "fingerprint-cache.json"), "{ not json at all", "utf-8");
    setFingerprintCaptureTestOverridesForTest({ getConfigDir: () => dir });

    const template = loadTemplate();
    expect(template._source).toBe("bundled");
  });
});

describe("B-W7-96: a chmod hardening failure does not abandon a readable fresh fingerprint", () => {
  function freshCacheBody(): string {
    return JSON.stringify({
      ...template,
      _captured: new Date().toISOString(),
    });
  }

  it("a chmod failure other than ENOENT falls through to the read and serves the valid cached template", async () => {
    const dir = await makeTempDir("bw796-chmod");
    await writeFile(join(dir, "fingerprint-cache.json"), freshCacheBody(), "utf-8");
    setFingerprintCaptureTestOverridesForTest({
      getConfigDir: () => dir,
      chmodCachePath: () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
    });

    const template = loadTemplate();
    expect(template._source).toBe("cached");
    expect(template.agent_identity).toBeTruthy();
  });

  it("an ENOENT chmod failure stays a benign null (no cache file yet)", async () => {
    const dir = await makeTempDir("bw796-enoent");
    setFingerprintCaptureTestOverridesForTest({
      getConfigDir: () => dir,
      chmodCachePath: () => {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      },
    });

    const template = loadTemplate();
    expect(template._source).toBe("bundled");
  });
});

describe("B-W7-102: a capture-server 500 surfaces its reason - the failure is never unrecoverable", () => {
  it("a malformed presented request fails typed naming the capture-server rejection", async () => {
    await makeTempDir("bw7102-server-500");
    setFingerprintCaptureTestOverridesForTest({
      findClaudeBinary: () => "/mock/claude",
      runClaudeCapture: async ({ baseUrl }) => {
        await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{ this is not json",
        });
      },
    });

    await expect(captureLiveTemplateAsync(5_000)).rejects.toThrow(
      /capture server rejected the presented request/s,
    );
  });

  it("a clean exit that never reached the server carries the child stderr excerpt", async () => {
    const dir = await makeTempDir("bw7102-stderr");
    await installFakeClaude(
      dir,
      "console.error('auth helper crashed: token store locked');\nprocess.exit(0);\n",
    );
    try {
      await expect(captureLiveTemplateAsync(5_000)).rejects.toThrow(
        /exited cleanly without reaching the capture server.*token store locked/s,
      );
    } finally {
      delete process.env.KYOLI_CLAUDE_CODE_PATH;
    }
  });
});

describe("B-W7-103: an evidence-write failure never throws away a successful extraction", () => {
  function createCapturedRequestBody(): Record<string, unknown> {
    const bundled = template;
    return {
      system: [
        `x-anthropic-billing-header: cc_version=${bundled.cc_version ?? "0.0.0"}.abc; cch=00000;`,
        bundled.agent_identity,
        bundled.system_prompt,
      ],
      tools: bundled.tools,
    };
  }

  it("an unwritable evidence path still resolves with the extracted template and a typed evidence error", async () => {
    const dir = await makeTempDir("bw7103-evidence");
    const evidenceDir = join(dir, "evidence");
    await mkdir(evidenceDir);
    const evidencePath = join(evidenceDir, "evidence.json");
    setFingerprintCaptureTestOverridesForTest({
      findClaudeBinary: () => "/mock/claude",
      runClaudeCapture: async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(createCapturedRequestBody()),
        });
        expect(response.status).toBe(200);
      },
    });
    await chmod(evidenceDir, 0o500);
    try {
      const captured = await captureLiveTemplateAsync(5_000, { cacheControlEvidencePath: evidencePath });

      expect(captured).not.toBeNull();
      expect(captured?._source).toBe("live");
      expect(captured?.agent_identity).toBeTruthy();
      expect(captured?.evidenceWriteError).toBeDefined();
      expect(captured?.evidenceWriteError).toContain(evidencePath);
      expect(captured?.evidenceWriteError).toMatch(/evidence file could not be written/i);
    } finally {
      await chmod(evidenceDir, 0o700);
    }
  });

  it("a writable evidence path still writes the evidence file and carries no evidence error", async () => {
    const dir = await makeTempDir("bw7103-evidence-ok");
    const evidencePath = join(dir, "evidence.json");
    setFingerprintCaptureTestOverridesForTest({
      findClaudeBinary: () => "/mock/claude",
      runClaudeCapture: async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(createCapturedRequestBody()),
        });
        expect(response.status).toBe(200);
      },
    });

    const captured = await captureLiveTemplateAsync(5_000, { cacheControlEvidencePath: evidencePath });
    expect(captured?.evidenceWriteError).toBeUndefined();
    const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as { cc_version?: string };
    expect(evidence.cc_version).toBe(template.cc_version);
  });
});
