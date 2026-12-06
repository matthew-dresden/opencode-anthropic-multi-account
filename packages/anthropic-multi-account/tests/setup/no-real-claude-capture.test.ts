import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeCodeIntegration } from "../../src/claude-code";

// Guards the package-wide test wiring (vitest.config.ts setupFiles): a unit
// test that reaches the live fingerprint refresh must not execute a claude
// binary, even when one is installed or pointed at by KYOLI_CLAUDE_CODE_PATH.
describe("unit tests never spawn a real claude capture (B-W7-151)", () => {
  let dir: string | undefined;
  const previousPath = process.env.KYOLI_CLAUDE_CODE_PATH;

  afterEach(async () => {
    if (previousPath === undefined) delete process.env.KYOLI_CLAUDE_CODE_PATH;
    else process.env.KYOLI_CLAUDE_CODE_PATH = previousPath;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("a forced live refresh is a no-op: the claude binary is never executed", async () => {
    dir = await mkdtemp(join(tmpdir(), "kyoli-no-capture-"));
    const marker = join(dir, "executed");
    const fakeClaude = join(dir, "fake-claude.js");
    await writeFile(
      fakeClaude,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed");\n`,
      "utf8",
    );
    process.env.KYOLI_CLAUDE_CODE_PATH = fakeClaude;

    const refreshed = await claudeCodeIntegration.refreshLiveFingerprint({ force: true });

    expect(refreshed).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });
});
