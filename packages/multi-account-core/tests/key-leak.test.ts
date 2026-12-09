import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { debugLog, showToast } from "../src/utils";
import { isCorruptStorageError, loadAccounts, readStorageFromDisk } from "../src/storage";
import {
  assertNoKeyIn,
  enterProcess,
  fabricateKey,
  hostAcceptedMalformedKeyCases,
  malformedKeyCases,
  nestedCauseError,
  nodeHeaderError,
  serializeEverything,
} from "./support/key-fixtures";
import { createMockClient, createTestDir } from "./helpers";

const { getConfigMock } = vi.hoisted(() => ({ getConfigMock: vi.fn(() => ({ quiet_mode: false, debug: true })) }));
vi.mock("../src/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config")>()),
  getConfig: getConfigMock,
}));

const ALL_CASES = [...malformedKeyCases(), ...hostAcceptedMalformedKeyCases()];

describe("a malformed stored key is refused at load as a set (multi-account-core storage)", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = createTestDir();
    await fs.mkdir(dir, { recursive: true });
    path = join(dir, "accounts.json");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function account(index: number, overrides: Record<string, unknown> = {}) {
    return {
      uuid: `uuid-${index}`,
      refreshToken: fabricateKey(40),
      accessToken: fabricateKey(40),
      expiresAt: Date.now() + 3_600_000,
      addedAt: index + 1,
      lastUsed: index + 1,
      enabled: true,
      ...overrides,
    };
  }

  const FIELDS = ["accessToken", "refreshToken"] as const;
  const MATRIX = FIELDS.flatMap((field) => ALL_CASES.map((c) => [`${field}: ${c.label}`, field, c] as const));

  test.each(MATRIX)("refuses the store as a set with an error that names the path, zero-based index and field and carries no key text: %s", async (_label, field, testCase) => {
    const accounts = [account(0), account(1), account(2, { [field]: testCase.key })];
    await fs.writeFile(path, JSON.stringify({ version: 1, accounts }), "utf-8");
    const before = await fs.readFile(path, "utf-8");

    const failure = await loadAccounts(path).then(
      (storage) => ({ storage }),
      (error: unknown) => ({ error }),
    );

    expect("error" in failure, "a malformed key must refuse the whole pool; entries are never dropped").toBe(true);
    const error = "error" in failure ? failure.error : undefined;
    expect(isCorruptStorageError(error)).toBe(true);
    const text = serializeEverything(error);
    assertNoKeyIn("storage refusal", testCase, text);
    expect(text).toContain(path);
    expect(text).toContain("index 2");
    expect(text).toContain(field);
    expect(await fs.readFile(path, "utf-8"), "the refused file is left untouched").toBe(before);
    expect((await fs.readdir(dir)).filter((name) => name.includes(".corrupt.")), "no copy of the malformed credential is written").toEqual([]);
  });

  test("readStorageFromDisk refuses the same way (the single load choke point)", async () => {
    const testCase = ALL_CASES[0]!;
    await fs.writeFile(path, JSON.stringify({ version: 1, accounts: [account(0, { accessToken: testCase.key })] }), "utf-8");
    await expect(readStorageFromDisk(path, false)).rejects.toSatisfy((error: unknown) => isCorruptStorageError(error));
  });

  test("the store refuses to WRITE a malformed token too", async () => {
    const testCase = ALL_CASES[0]!;
    const { AccountStore } = await import("../src/account-store");
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
    try {
      const store = new AccountStore("accounts.json");
      await store.addAccount({
        uuid: "uuid-ok",
        refreshToken: fabricateKey(40),
        accessToken: fabricateKey(40),
        addedAt: 1,
        lastUsed: 1,
        enabled: true,
        planTier: "",
        consecutiveAuthFailures: 0,
        isAuthDisabled: false,
      });
      const refused = await store
        .addAccount({
          uuid: "uuid-bad",
          refreshToken: fabricateKey(40),
          accessToken: testCase.key,
          addedAt: 2,
          lastUsed: 2,
          enabled: true,
          planTier: "",
          consecutiveAuthFailures: 0,
          isAuthDisabled: false,
        })
        .then(() => undefined, (error: unknown) => error);
      expect(refused).toBeInstanceOf(Error);
      assertNoKeyIn("write refusal", testCase, serializeEverything(refused));
      expect((await loadAccounts(path))?.accounts.map((a) => a.uuid)).toEqual(["uuid-ok"]);
    } finally {
      if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previousConfigDir;
    }
  });

  test("isCorruptStorageError recognises a key-material error built by another copy of the module", () => {
    const foreign = Object.assign(new Error("refused"), { name: "CorruptStorageError", path: "/accounts.json", reason: "key-material" });
    expect(isCorruptStorageError(foreign)).toBe(true);
    expect(isCorruptStorageError(Object.assign(new Error("x"), { name: "CorruptStorageError", path: "/p", reason: "other" }))).toBe(false);
  });

  test("well-formed keys still load", async () => {
    await fs.writeFile(path, JSON.stringify({ version: 1, accounts: [account(0), account(1)] }), "utf-8");
    const storage = await loadAccounts(path);
    expect(storage?.accounts).toHaveLength(2);
  });
});

describe("in these cases the log sinks carry no key material (multi-account-core utils)", () => {
  const CASES = malformedKeyCases();

  test.each(CASES.map((c) => [c.label, c] as const))("debugLog scrubs a 3-deep cause chain, stack and JSON: %s", async (_label, testCase) => {
    enterProcess(testCase);
    const client = createMockClient();
    const logged: string[] = [];
    client.app.log = async (params) => {
      logged.push(JSON.stringify(params));
    };
    const error = nestedCauseError(testCase.key);
    debugLog(client, "upstream failed", { error, stack: error.stack, json: JSON.stringify(error, Object.getOwnPropertyNames(error)) });
    await Promise.resolve();
    expect(logged).toHaveLength(1);
    assertNoKeyIn("debugLog", testCase, logged.join("\n"));
  });

  test.each(CASES.map((c) => [c.label, c] as const))("a failed toast's delivery error is logged without key text: %s", async (_label, testCase) => {
    enterProcess(testCase);
    const client = createMockClient();
    const logged: string[] = [];
    client.app.log = async (params) => {
      logged.push(JSON.stringify(params));
    };
    client.tui.showToast = async () => {
      throw nodeHeaderError(`Bearer ${testCase.key}`);
    };
    await showToast(client, "hello", "info");
    expect(logged).toHaveLength(1);
    assertNoKeyIn("toast failure log", testCase, logged.join("\n"));
  });
});
