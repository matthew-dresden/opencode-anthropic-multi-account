import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { SQLiteAccountStore } from "@kyoli-gam/core";

const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tsxLoaderPath = fileURLToPath(import.meta.resolve("tsx"));

// The fetch prelude answers the credits endpoint with a spent (unavailable)
// credit only, so the consume path finds no available target. All fixture
// identifiers are vendor-free stubs.
const fetchPrelude = [
  "globalThis.fetch = (url) => {",
  "  const body = JSON.stringify({",
  "    available_count: 0,",
  "    credits: [{ id: 'credit-stub-spent', status: 'redeemed' }],",
  "  });",
  "  return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));",
  "};",
].join("\n");

let workspaceDir: string | undefined;

afterAll(() => {
  if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true });
});

async function createCodexAccount(): Promise<string> {
  workspaceDir = mkdtempSync(join(tmpdir(), "kyoli-codex-reset-consume-"));
  const databasePath = join(workspaceDir, "kyoli.db");
  const store = new SQLiteAccountStore(databasePath);
  const account = await store.create({
    provider: "codex",
    kind: "oauth",
    name: "Stub consume account",
    credentials: {
      accessToken: "stub-access-token",
      refreshToken: "stub-refresh-token",
      accountId: "chatgpt-stub-account",
      expiresAt: Date.now() + 3_600_000,
    },
  });
  return account.id;
}

function runConsume(argv: string[]): { status: number | null; stdout: string; stderr: string } {
  if (!workspaceDir) throw new Error("the codex account fixture must be created before spawning the cli");
  const result = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      "--import",
      tsxLoaderPath,
      "--import",
      `data:text/javascript,${encodeURIComponent(fetchPrelude)}`,
      cliPath,
      "codex-reset",
      "consume",
      ...argv,
    ],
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

describe("B-W7-88: codex-reset consume that consumes nothing does not exit 0", () => {
  it("exits 1 in --json mode when no credit is available, with consumed:false and a reason", async () => {
    const accountId = await createCodexAccount();

    const result = runConsume([accountId, "--json"]);

    expect(result.stderr).toBe("");
    const payload = JSON.parse(result.stdout) as {
      consumed: boolean;
      reason?: string;
      credits: { credits: Array<{ id: string; status?: string }> };
    };
    expect(payload.consumed).toBe(false);
    expect(payload.reason).toBe("no available credits");
    expect(payload.credits.credits).toEqual([{ id: "credit-stub-spent", status: "redeemed" }]);
    expect(result.status).toBe(1);
  });

  it("exits 1 in plain mode when no credit is available, naming the empty credit pool", async () => {
    const accountId = await createCodexAccount();

    const result = runConsume([accountId]);

    expect(result.stdout).toContain("No available Codex reset credits to redeem.");
    expect(result.status).toBe(1);
  });

  it("exits 1 when the requested --credit-id is not available, in both modes", async () => {
    const accountId = await createCodexAccount();

    const json = runConsume([accountId, "--json", "--credit-id", "credit-stub-missing"]);
    const jsonPayload = JSON.parse(json.stdout) as { consumed: boolean; reason?: string };
    expect(jsonPayload.consumed).toBe(false);
    expect(jsonPayload.reason).toBe("credit_id not available: credit-stub-missing");
    expect(json.status).toBe(1);

    const plain = runConsume([accountId, "--credit-id", "credit-stub-missing"]);
    expect(plain.stdout).toContain("credit_id not found among available credits: credit-stub-missing");
    expect(plain.status).toBe(1);
  });
});
