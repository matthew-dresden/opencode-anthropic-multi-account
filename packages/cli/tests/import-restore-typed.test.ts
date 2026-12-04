import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { importOpenCodeAccounts } from "../src/opencode-import";
import { restoreCodexCli } from "../src/codex-install";
import { restoreOpenCode } from "../src/opencode-install";
import { MemoryAccountStore } from "@kyoli-gam/core";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

describe("B-W7-09: a malformed account source fails typed, never imports zero", () => {
  it("a present-but-malformed source file fails the import typed, naming the path", async () => {
    const configDir = await makeTempDir("kyoli-bw709-malformed");
    // The declared source file exists but carries invalid JSON - the pre-fix
    // readOpenCodeAccounts swallowed this into zero accounts and "0 created".
    await writeFile(join(configDir, "openai-multi-account-accounts.json"), "{ not json at all", "utf-8");

    const store = new MemoryAccountStore();
    await expect(
      importOpenCodeAccounts(store, {
        configDir,
        claudeIdentity: { accountUuid: "local-claude-account", deviceId: "local-device" },
      }),
    ).rejects.toThrow(/openai-multi-account-accounts.json.*not valid JSON/i);
    expect(await store.list()).toHaveLength(0);
  });

  it("a source file with a non-accounts shape fails typed instead of reading as zero", async () => {
    const configDir = await makeTempDir("kyoli-bw709-shape");
    await writeFile(join(configDir, "openai-multi-account-accounts.json"), JSON.stringify({ something: "else" }), "utf-8");

    const store = new MemoryAccountStore();
    await expect(
      importOpenCodeAccounts(store, {
        configDir,
        claudeIdentity: { accountUuid: "local-claude-account", deviceId: "local-device" },
      }),
    ).rejects.toThrow(/openai-multi-account-accounts.json.*accounts array/i);
  });

  it("an absent source file stays a legitimate zero (no false failure)", async () => {
    const configDir = await makeTempDir("kyoli-bw709-absent");
    const store = new MemoryAccountStore();
    const result = await importOpenCodeAccounts(store, {
      configDir,
      claudeIdentity: { accountUuid: "local-claude-account", deviceId: "local-device" },
    });
    expect(result.created).toBe(0);
  });
});

describe("B-W7-10: a restore over an unreadable backup directory fails typed", () => {
  it("the opencode restore fails typed when the backup directory is unreadable (ENOTDIR)", async () => {
    // The config path's parent is a FILE, so scanning the backup directory
    // throws ENOTDIR - the pre-fix feeder swallowed this into "No backup
    // found" and a clean exit.
    const root = await makeTempDir("kyoli-bw710-opencode");
    const notADir = join(root, "blocker");
    await writeFile(notADir, "i am a file", "utf-8");
    const configDir = join(notADir, "opencode", "opencode.json");

    await expect(restoreOpenCode({ configDir })).rejects.toThrow(
      /unreadable.*never report .no backup found.|backup directory.*unreadable/i,
    );
  });

  it("the codex restore fails typed when the backup directory is unreadable (ENOTDIR)", async () => {
    const root = await makeTempDir("kyoli-bw710-codex");
    const notADir = join(root, "blocker");
    await writeFile(notADir, "i am a file", "utf-8");
    const configDir = join(notADir, "codex", "config.toml");

    await expect(restoreCodexCli({ configDir })).rejects.toThrow(/unreadable/i);
  });

  it("an explicit --backup that does not exist fails typed, never as a silent no-op", async () => {
    const root = await makeTempDir("kyoli-bw710-explicit");
    const configDir = join(root, "opencode", "opencode.json");
    const missingBackup = join(root, "no-such-backup.json");

    await expect(restoreOpenCode({ configDir, backupPath: missingBackup })).rejects.toThrow(
      /explicit backup.*does not exist/i,
    );
  });

  it("a genuinely absent backup directory stays a legitimate restored:false (no false failure)", async () => {
    const root = await makeTempDir("kyoli-bw710-legit");
    const configDir = join(root, "never-created", "opencode", "opencode.json");
    const result = await restoreOpenCode({ configDir });
    expect(result.restored).toBe(false);
  });
});
