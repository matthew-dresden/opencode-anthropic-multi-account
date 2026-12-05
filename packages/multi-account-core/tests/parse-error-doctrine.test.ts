import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { loadConfig, initCoreConfig, resetConfigCache, updateConfigField } from "../src/config";
import { loadPoolChainConfig } from "../src/pool-config-store";
import { loadAccounts } from "../src/storage";
import { setupTestEnv } from "./helpers";

const CONFIG_FILENAME = "core-config-doctrine.json";

let cleanup: (() => Promise<void>) | undefined;
let configPath = "";

beforeEach(async () => {
  const env = await setupTestEnv();
  cleanup = env.cleanup;
  configPath = join(env.dir, CONFIG_FILENAME);
  initCoreConfig(CONFIG_FILENAME);
  resetConfigCache();
});

afterEach(async () => {
  resetConfigCache();
  if (cleanup) {
    await cleanup();
    cleanup = undefined;
  }
});

// The doctrine of record (owner ruling, 2026-12-05): typed error surfaces
// never interpolate raw JSON.parse message fragments of file content. V8
// parse errors quote a window of the input verbatim, so any ${error.message}
// from a JSON.parse carries file content into logs/stderr - whatever that
// file later holds. The fragment-free form names the path, the cause class,
// and the remediation. fs errno messages (ENOENT/EACCES) do NOT embed file
// content and keep their interpolations. Every canary below is vendor-free
// and sub-threshold (canary-1a2b3c4d).
describe("the raw-parse-message doctrine: the plugin config surface never quotes file content", () => {
  test("loadConfig on a corrupt config names the path, the cause class, and the remediation - never a content fragment", async () => {
    await fs.writeFile(configPath, '{"adminToken": "canary-1a2b3c4d", "lanes": ##}', "utf-8");

    const error: unknown = await loadConfig().then(
      () => {
        throw new Error("the corrupt config must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(configPath);
    expect(message).toMatch(/not valid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("adminToken");
    expect(message).not.toContain("lanes");
    expect(message).not.toContain("##");
    expect(message).not.toContain("Unexpected token");
  });

  test("updateConfigField over a corrupt config fails fragment-free and leaves the file untouched", async () => {
    const corrupt = '{"adminToken": "canary-1a2b3c4d", "lanes": ##}';
    await fs.writeFile(configPath, corrupt, "utf-8");

    const error: unknown = await updateConfigField("quiet_mode", true).then(
      () => {
        throw new Error("the one-field update over a corrupt config must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(configPath);
    expect(message).toMatch(/not valid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("adminToken");
    expect(message).not.toContain("lanes");
    expect(message).not.toContain("##");
    expect(message).not.toContain("Unexpected token");
    expect(await fs.readFile(configPath, "utf-8")).toBe(corrupt);
  });
});

describe("the raw-parse-message doctrine: the pool/chain config surface never quotes file content", () => {
  test("loadPoolChainConfig on a corrupt pool config names the path, the cause class, and the remediation", async () => {
    const poolPath = join(configPath, "..", "multiauth-pools.json");
    await fs.writeFile(poolPath, '{"pools": [{"name": "canary-1a2b3c4d"}], "chains": ##}', "utf-8");

    const error: unknown = await loadPoolChainConfig().then(
      () => {
        throw new Error("the corrupt pool config must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("multiauth-pools.json");
    expect(message).toMatch(/not valid JSON/);
    expect(message).toMatch(/cascade failover is NOT silently disabled/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("chains");
    expect(message).not.toContain("##");
    expect(message).not.toContain("Unexpected token");
  });
});

describe("the raw-parse-message doctrine: the parse position cannot be spoofed by payload digits", () => {
  test("a corrupt accounts file whose payload carries position-shaped text never surfaces those digits as the parse position", async () => {
    // V8 quotes a window around the offending token. With the payload text
    // `position 4242` inside that window, the unanchored /position (\d+)/
    // extracts 4242 as a fake parser position. Only a message-FINAL
    // "at position N" is a position the parser itself reported.
    const env = await setupTestEnv();
    try {
      const storagePath = join(env.dir, "multiauth-accounts.json");
      await fs.writeFile(storagePath, '{"accounts": [{"refresh": "canary-1a2b3c4d"}], "note": position 4242 gone}', "utf-8");

      const error: unknown = await loadAccounts(storagePath).then(
        () => {
          throw new Error("the corrupt accounts file must fail typed");
        },
        (rejected: unknown) => rejected,
      );

      expect(error).toBeInstanceOf(Error);
      const cause = (error as { cause?: unknown }).cause;
      const causeMessage = cause instanceof Error ? cause.message : String(cause);
      expect(causeMessage).not.toMatch(/position 4242/);
      expect(causeMessage).not.toMatch(/at position 4\b/);
      expect(causeMessage).not.toContain("canary-1a2b3c4d");
      expect(causeMessage).toMatch(/JSON parse failed at position/);
    } finally {
      await env.cleanup();
    }
  });
});
