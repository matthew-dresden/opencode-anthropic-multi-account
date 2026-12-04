import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMockClient, setupTestEnv } from "./helpers";

const { ClaudeMultiAuthPlugin } = await import("../src/index");

const ACCOUNTS_FILENAME = "anthropic-multi-account-accounts.json";

afterEach(() => {
  // setupTestEnv cleanup is per-test via its own handle; nothing global here.
});

describe("B-W7-07: the plugin load fails typed, never registers hooks uninitialized", () => {
  it("a lifecycle load failure (corrupt accounts store) rejects the plugin load typed", async () => {
    const { dir, cleanup } = await setupTestEnv();
    try {
      // The accounts file is corrupt -> store.load() throws CorruptStorageError
      // (the landed B-W7-04 fail-closed behavior). The plugin's lifecycle.load
      // must propagate that failure: pre-fix it swallowed with
      // `.catch(() => {})` and returned hooks that run uninitialized.
      await writeFile(join(dir, ACCOUNTS_FILENAME), "{ this is not valid json", "utf-8");

      await expect(
        ClaudeMultiAuthPlugin({ client: createMockClient() } as never),
      ).rejects.toThrow(/accounts store is corrupt/i);
    } finally {
      await cleanup();
    }
  });

  it("a healthy fresh install still loads (hooks returned; no over-tightening)", async () => {
    const { cleanup } = await setupTestEnv();
    try {
      const plugin = await ClaudeMultiAuthPlugin({ client: createMockClient() } as never);
      expect(plugin).toBeTruthy();
    } finally {
      await cleanup();
    }
  });
});
