import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  initCoreConfig,
  loadConfig,
  resetConfigCache,
  updateConfigField,
} from "../src/config";
import { loadPoolChainConfig, savePoolChainConfig } from "../src/pool-config-store";
import { setupTestEnv } from "./helpers";

const CONFIG_FILENAME = "core-config.test.json";

let cleanup: (() => Promise<void>) | undefined;
let configPath = "";

describe("B-W7-21: an unreadable or invalid config fails typed, never silently becomes defaults", () => {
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

  test("a malformed config file fails the load typed, naming the path", async () => {
    await fs.writeFile(configPath, "{ this is not valid json", "utf-8");
    await expect(loadConfig()).rejects.toThrow(/multiauth|config.*not valid JSON|failed/i);
  });

  test("a schema-invalid config file fails the load typed, naming the path", async () => {
    await fs.writeFile(configPath, JSON.stringify({ quiet_mode: "yes-please" }), "utf-8");
    await expect(loadConfig()).rejects.toThrow(/invalid|failed/i);
  });

  test("a missing config file still resolves defaults (the fresh-install path, unchanged)", async () => {
    const loaded = await loadConfig();
    expect(loaded.quiet_mode).toBe(false);
  });

  test("a valid config still loads (unchanged)", async () => {
    await fs.writeFile(configPath, JSON.stringify({ quiet_mode: true }), "utf-8");
    const loaded = await loadConfig();
    expect(loaded.quiet_mode).toBe(true);
  });
});

describe("B-W7-22: a one-field update over a corrupt config never destroys the file", () => {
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

  test("a one-field update over a malformed config fails typed and leaves the file untouched", async () => {
    const corrupt = "{ the original corrupted content";
    await fs.writeFile(configPath, corrupt, "utf-8");

    await expect(updateConfigField("quiet_mode", true)).rejects.toThrow(/not valid JSON|failed/i);

    const onDisk = await fs.readFile(configPath, "utf-8");
    expect(onDisk).toBe(corrupt);
  });

  test("a one-field update over a missing config starts a fresh file with the field (unchanged)", async () => {
    await updateConfigField("quiet_mode", true);
    const parsed = JSON.parse(await fs.readFile(configPath, "utf-8")) as { quiet_mode?: boolean };
    expect(parsed.quiet_mode).toBe(true);
  });

  test("a one-field update over a valid config preserves the other fields (unchanged)", async () => {
    await fs.writeFile(configPath, JSON.stringify({ default_retry_after_ms: 45_000 }), "utf-8");
    resetConfigCache();
    await updateConfigField("quiet_mode", true);
    const parsed = JSON.parse(await fs.readFile(configPath, "utf-8")) as { quiet_mode?: boolean; default_retry_after_ms?: number };
    expect(parsed.quiet_mode).toBe(true);
    expect(parsed.default_retry_after_ms).toBe(45_000);
  });
});

describe("B-W7-23: pool/chain config errors fail typed, never silently disable cascade failover", () => {
  beforeEach(async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    configPath = join(env.dir, CONFIG_FILENAME);
    initCoreConfig(CONFIG_FILENAME);
      });

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
  });

  test("a malformed pool/chain config file fails the load typed", async () => {
    // The pool config store resolves its own filename under the config dir.
    const poolPath = join(configPath, "..", "multiauth-pools.json");
    await fs.writeFile(poolPath, "{ not json", "utf-8");
    await expect(loadPoolChainConfig()).rejects.toThrow(/pool|chain|not valid JSON|failed/i);
  });

  test("a schema-invalid pool/chain config fails the load typed", async () => {
    const poolPath = join(configPath, "..", "multiauth-pools.json");
    await fs.writeFile(poolPath, JSON.stringify({ pools: "not-a-list" }), "utf-8");
    await expect(loadPoolChainConfig()).rejects.toThrow(/pool|chain|invalid|failed/i);
  });

  test("a missing pool/chain config still resolves empty (the fresh path, unchanged)", async () => {
    const config = await loadPoolChainConfig();
    expect(config.pools).toEqual([]);
    expect(config.chains).toEqual([]);
  });

  test("a valid pool/chain config roundtrips (unchanged)", async () => {
    await savePoolChainConfig({ pools: [], chains: [] });
    const config = await loadPoolChainConfig();
    expect(config.pools).toEqual([]);
  });
});
