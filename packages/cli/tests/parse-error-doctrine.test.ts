import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCliConfig } from "../src/config";
import { importOpenCodeAccounts } from "../src/opencode-import";
import { installOpenCode } from "../src/opencode-install";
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

// The doctrine of record (owner ruling, 2026-12-05): typed error surfaces
// never interpolate raw JSON.parse message fragments of file content. V8
// parse errors quote a window of the input verbatim, so any ${error.message}
// from a JSON.parse carries file content into logs/stderr - whatever that
// file later holds (toward secrets). The fragment-free form names the path,
// the cause class, and the remediation. fs errno messages keep their
// interpolations. Every canary below is vendor-free and sub-threshold.
describe("the raw-parse-message doctrine: the cli config parse position cannot be spoofed by payload digits", () => {
  it("a corrupt config whose payload carries position-shaped text never surfaces those digits as the parse position", async () => {
    const path = join(await makeTempDir("kyoli-doctrine-masquerade"), "kyoli-config.json");
    // The V8 window quotes `position 4` from the payload; the unanchored
    // /position (\d+)/ extracts it as a fake parser position. Only a
    // message-FINAL "at position N" is the parser's own report.
    await writeFile(path, '{"a":"q","b":position 4242 gone}');

    const error: unknown = await loadCliConfig(["kyoli", "serve", "--config", path], {}).then(
      () => {
        throw new Error("the corrupt config must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).not.toMatch(/at position 4242/);
    expect(message).not.toMatch(/at position 4\b/);
    expect(message).toContain("JSON parse failed at position unknown");
    expect(message).not.toContain("Unexpected token");
  });
});

describe("the raw-parse-message doctrine: the opencode account import surface never quotes source content", () => {
  it("a corrupt credential-bearing source names the path, the cause class, and the remediation - never a content fragment", async () => {
    const configDir = await makeTempDir("kyoli-doctrine-import");
    await writeFile(
      join(configDir, "openai-multi-account-accounts.json"),
      '{"accounts": [{"uuid": "canary-1a2b3c4d-99", "email": "canary-1a2b3c4d@example.invalid"}], "x": ##}',
    );

    const error: unknown = await importOpenCodeAccounts(new MemoryAccountStore(), {
      configDir,
      claudeIdentity: { accountUuid: "local-claude-account", deviceId: "local-device" },
    }).then(
      () => {
        throw new Error("the corrupt source must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("openai-multi-account-accounts.json");
    expect(message).toMatch(/not valid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("uuid");
    expect(message).not.toContain("##");
    expect(message).not.toContain("Unexpected token");
    expect(message).not.toContain('{"accounts"');
  });
});

describe("the raw-parse-message doctrine: the opencode install surface never quotes opencode file content", () => {
  it("a corrupt opencode.json fails the install typed, fragment-free", async () => {
    const root = await makeTempDir("kyoli-doctrine-install-config");
    const configDir = join(root, "opencode");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "opencode.json"), '{"model": "canary-1a2b3c4d-99", "x": ##}');

    const error: unknown = await installOpenCode(
      { host: "127.0.0.1", port: 2021 },
      { configDir, dryRun: true, env: { XDG_DATA_HOME: join(root, "data") } },
    ).then(
      () => {
        throw new Error("the corrupt opencode config must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("opencode.json");
    expect(message).toMatch(/not valid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain('"model"');
    expect(message).not.toContain("##");
    expect(message).not.toContain("Unexpected token");
  });

  it("a corrupt credential-bearing auth.json fails the install typed, fragment-free", async () => {
    const root = await makeTempDir("kyoli-doctrine-install-auth");
    const configDir = join(root, "opencode");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "opencode.json"), "{}");
    const dataDir = join(root, "data");
    await mkdir(join(dataDir, "opencode"), { recursive: true });
    await writeFile(
      join(dataDir, "opencode", "auth.json"),
      '{"openai": {"apikey": "canary-1a2b3c4d"}, "x": ##}',
    );

    const error: unknown = await installOpenCode(
      { host: "127.0.0.1", port: 2021 },
      { configDir, dryRun: true, env: { XDG_DATA_HOME: dataDir } },
    ).then(
      () => {
        throw new Error("the corrupt auth file must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("auth.json");
    expect(message).toMatch(/not valid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("apikey");
    expect(message).not.toContain('"openai"');
    expect(message).not.toContain("##");
    expect(message).not.toContain("Unexpected token");
  });
});
