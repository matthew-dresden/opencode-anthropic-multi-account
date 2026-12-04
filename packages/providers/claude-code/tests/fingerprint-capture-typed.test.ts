import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

const {
  captureLiveTemplateAsync,
  refreshLiveFingerprintAsync,
  setFingerprintCaptureTestOverridesForTest,
} = await import("../src/fingerprint-capture");

const tempDirs: string[] = [];

afterEach(async () => {
  setFingerprintCaptureTestOverridesForTest(null);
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
