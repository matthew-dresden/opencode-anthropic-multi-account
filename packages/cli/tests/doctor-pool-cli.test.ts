import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { SQLiteAccountStore } from "@kyoli-gam/core";

const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tsxLoaderPath = fileURLToPath(import.meta.resolve("tsx"));

let workspaceDir: string | undefined;

afterAll(async () => {
  if (workspaceDir) await rm(workspaceDir, { recursive: true, force: true });
});

async function createWorkspace(): Promise<{ configPath: string; databasePath: string }> {
  workspaceDir = await mkdtemp(join(tmpdir(), "kyoli-doctor-pool-"));
  const databasePath = join(workspaceDir, "kyoli.db");
  const configPath = join(workspaceDir, "kyoli-config.json");
  await writeFile(configPath, JSON.stringify({ databasePath }));
  return { configPath, databasePath };
}

async function runDoctorPool(configPath: string): Promise<{
  status: number | null;
  report: { summary: { pass: number; warn: number; fail: number }; checks: Array<{ name: string; status: string; detail: string }> };
}> {
  const result = spawnSync(
    process.execPath,
    ["--conditions=source", "--import", tsxLoaderPath, cliPath, "doctor", "pool", "--json", "--config", configPath],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
    },
  );

  if (!result.stdout.trim()) {
    throw new Error(result.stderr || `doctor pool exited without output (${result.status ?? "unknown"})`);
  }

  return { status: result.status, report: JSON.parse(result.stdout) };
}

describe("doctor pool exit codes", () => {
  it("exits non-zero when the pool is unreachable (no accounts at all)", async () => {
    const { configPath } = await createWorkspace();

    const { status, report } = await runDoctorPool(configPath);

    const inventory = report.checks.find((check) => check.name === "account inventory");
    expect(inventory).toBeDefined();
    expect(inventory?.status).toBe("fail");
    expect(report.summary.fail).toBeGreaterThan(0);
    expect(status).toBe(1);
  });

  it("exits non-zero when the pool is degraded (accounts exist but none are ready)", async () => {
    const { configPath, databasePath } = await createWorkspace();
    const store = new SQLiteAccountStore(databasePath);
    await store.create({
      provider: "codex",
      kind: "oauth",
      name: "Disabled codex account",
      enabled: false,
      credentials: { accessToken: "access-token-disabled" },
    });

    const { status, report } = await runDoctorPool(configPath);

    const ready = report.checks.find((check) => check.name === "ready accounts");
    expect(ready).toBeDefined();
    expect(ready?.status).toBe("fail");
    expect(report.summary.fail).toBeGreaterThan(0);
    expect(status).toBe(1);
  });
});
