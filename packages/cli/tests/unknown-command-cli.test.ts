import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tsxLoaderPath = fileURLToPath(import.meta.resolve("tsx"));

let workspaceDir: string | undefined;

afterAll(() => {
  if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true });
});

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  workspaceDir ??= mkdtempSync(join(tmpdir(), "kyoli-unknown-command-"));
  const result = spawnSync(
    process.execPath,
    ["--conditions=source", "--import", tsxLoaderPath, cliPath, ...args],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        KYOLI_DATABASE_PATH: join(workspaceDir, "kyoli.db"),
        KYOLI_CONFIG_PATH: join(workspaceDir, "absent-config.json"),
      },
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// B-W7-140: a typo'd top-level command used to fall into help and exit 0,
// silently "succeeding". Only an UNKNOWN command may fail; the no-arg
// invocation keeps the help + exit 0 contract.
describe("B-W7-140: unknown top-level commands fail typed with a non-zero exit", () => {
  it("exits non-zero and names the unknown command on stderr", () => {
    const result = runCli(["definitely-not-a-command"]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unknown command: definitely-not-a-command");
    expect(result.stdout).not.toContain("Usage:");
  });

  it("keeps help + exit 0 when the cli is invoked with no command", () => {
    const result = runCli([]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage:");
    expect(result.stderr).toBe("");
  });
});
