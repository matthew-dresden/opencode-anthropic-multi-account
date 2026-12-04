import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ACCOUNTS_FILENAME } from "../src/constants";
import {
  CorruptStorageError,
  deduplicateAccounts,
  loadAccounts,
  readStorageFromDisk,
} from "../src/storage";
import type { AccountStorage, StoredAccount } from "../src/types";
import { setupTestEnv } from "./helpers";

type TestEnv = Awaited<ReturnType<typeof setupTestEnv>>;

let testEnv: TestEnv | null = null;

function getStoragePath(): string {
  if (!testEnv) {
    throw new Error("Test environment is not initialized");
  }
  return join(testEnv.dir, ACCOUNTS_FILENAME);
}

function createAccount(index: number, overrides: Partial<StoredAccount> = {}): StoredAccount {
  const baseTime = 1_700_000_000_000 + index;
  const base: StoredAccount = {
    uuid: `uuid-${index}`,
    email: `user${index}@example.com`,
    planTier: "",
    refreshToken: `refresh-${index}`,
    addedAt: baseTime,
    lastUsed: baseTime,
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    ...overrides,
  };

  return { ...base, ...overrides };
}

function createStorage(accounts: StoredAccount[]): AccountStorage {
  return { version: 1, accounts };
}

describe("storage", () => {
  beforeEach(async () => {
    testEnv = await setupTestEnv();
  });

  afterEach(async () => {
    if (testEnv) {
      await testEnv.cleanup();
      testEnv = null;
    }
  });

  describe("loadAccounts", () => {
    test("returns null when file does not exist", async () => {
      const storage = await loadAccounts();
      expect(storage).toBe(null);
    });

    test("returns valid storage when file exists", async () => {
      const stored = createStorage([createAccount(1)]);
      await fs.writeFile(getStoragePath(), `${JSON.stringify(stored, null, 2)}\n`, "utf-8");

      const loaded = await loadAccounts();
      expect(loaded === null).toBe(false);
      expect(loaded?.version).toBe(1);
      expect((loaded?.accounts || []).length).toBe(1);
      expect(loaded?.accounts[0]?.uuid).toBe("uuid-1");
      expect(loaded?.accounts[0]?.refreshToken).toBe("refresh-1");
    });

    test("preserves rate-limit cooldown provenance fields", async () => {
      const stored = createStorage([createAccount(2, {
        rateLimitResetAt: 1_700_000_060_000,
        rateLimitCooldownUntil: 1_700_000_060_000,
        rateLimitObservedAt: 1_700_000_000_000,
      })]);
      await fs.writeFile(getStoragePath(), `${JSON.stringify(stored, null, 2)}\n`, "utf-8");

      const loaded = await loadAccounts();

      expect(loaded?.accounts[0]).toMatchObject({
        rateLimitResetAt: 1_700_000_060_000,
        rateLimitCooldownUntil: 1_700_000_060_000,
        rateLimitObservedAt: 1_700_000_000_000,
      });
    });

    test("fails closed on corrupt JSON: typed error, backup kept, original bytes untouched", async () => {
      const corruptBytes = Buffer.from("{ this-is-not-valid-json", "utf-8");
      await fs.writeFile(getStoragePath(), corruptBytes);

      const error: unknown = await loadAccounts().then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(CorruptStorageError);
      if (!(error instanceof CorruptStorageError)) {
        throw new Error("Expected CorruptStorageError");
      }
      expect(error.reason).toBe("parse");
      expect(error.path).toBe(getStoragePath());
      expect(error.message).toContain(getStoragePath());

      if (!testEnv) {
        throw new Error("Test environment is not initialized");
      }
      const original = await fs.readFile(getStoragePath());
      expect(original.equals(corruptBytes)).toBe(true);

      const files = await fs.readdir(testEnv.dir);
      const backups = files.filter(
        (name) => name.startsWith(`${ACCOUNTS_FILENAME}.corrupt.`) && name.endsWith(".bak"),
      );
      expect(backups.length).toBe(1);

      const backup = await fs.readFile(join(testEnv.dir, backups[0]!));
      expect(backup.equals(corruptBytes)).toBe(true);

      // The backup carries the same credential-bearing bytes: the
      // owner-only mode (the store's own posture, never 0o644).
      const backupStat = await fs.stat(join(testEnv.dir, backups[0]!));
      expect(backupStat.mode & 0o777).toBe(0o600);
    });

    test("the parse cause is sanitized (never a file-content snippet)", async () => {
      const corruptBytes = Buffer.from('{ "accounts": [{ "refresh": "secret-token-material" ] }', "utf-8");
      await fs.writeFile(getStoragePath(), corruptBytes);

      const error: unknown = await loadAccounts().then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(CorruptStorageError);
      if (!(error instanceof CorruptStorageError)) {
        throw new Error("Expected CorruptStorageError");
      }
      // The cause names the position figure only - the credential
      // snippet V8 would embed is never surfaced.
      const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
      expect(cause).toMatch(/position \d+|unknown/);
      expect(cause).not.toContain("secret-token-material");
    });

    test("fails closed on invalid schema: typed error, backup kept, original bytes untouched", async () => {
      const invalidStorage = { version: 2, accounts: [] };
      const invalidBytes = Buffer.from(`${JSON.stringify(invalidStorage, null, 2)}\n`, "utf-8");
      await fs.writeFile(getStoragePath(), invalidBytes);

      const error: unknown = await loadAccounts().then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(CorruptStorageError);
      if (!(error instanceof CorruptStorageError)) {
        throw new Error("Expected CorruptStorageError");
      }
      expect(error.reason).toBe("schema");
      expect(error.path).toBe(getStoragePath());

      if (!testEnv) {
        throw new Error("Test environment is not initialized");
      }
      const original = await fs.readFile(getStoragePath());
      expect(original.equals(invalidBytes)).toBe(true);

      const files = await fs.readdir(testEnv.dir);
      const backups = files.filter(
        (name) => name.startsWith(`${ACCOUNTS_FILENAME}.corrupt.`) && name.endsWith(".bak"),
      );
      expect(backups.length).toBe(1);
    });
  });

  describe("readStorageFromDisk", () => {
    test("returns null when the file does not exist", async () => {
      const storage = await readStorageFromDisk(getStoragePath());
      expect(storage).toBe(null);
    });

    test("defaults backupOnCorrupt to false: typed error, no backup, original bytes untouched", async () => {
      const corruptBytes = Buffer.from("{ this-is-not-valid-json", "utf-8");
      await fs.writeFile(getStoragePath(), corruptBytes);

      const error: unknown = await readStorageFromDisk(getStoragePath()).then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(CorruptStorageError);
      if (!(error instanceof CorruptStorageError)) {
        throw new Error("Expected CorruptStorageError");
      }
      expect(error.reason).toBe("parse");

      if (!testEnv) {
        throw new Error("Test environment is not initialized");
      }
      const original = await fs.readFile(getStoragePath());
      expect(original.equals(corruptBytes)).toBe(true);

      const files = await fs.readdir(testEnv.dir);
      const backups = files.filter(
        (name) => name.startsWith(`${ACCOUNTS_FILENAME}.corrupt.`) && name.endsWith(".bak"),
      );
      expect(backups.length).toBe(0);
    });
  });

  describe("deduplicateAccounts", () => {
    test("removes duplicate uuids and keeps the newest by lastUsed", () => {
      const older = createAccount(40, { uuid: "dup", lastUsed: 100, refreshToken: "old-token" });
      const newer = createAccount(41, { uuid: "dup", lastUsed: 200, refreshToken: "new-token" });
      const unique = createAccount(42, { uuid: "unique" });

      const result = deduplicateAccounts([older, newer, unique]);

      expect(result.length).toBe(2);
      const deduped = result.find((account) => account.uuid === "dup");
      expect(deduped?.lastUsed).toBe(200);
      expect(deduped?.refreshToken).toBe("new-token");
    });

    test("keeps accounts without uuid", () => {
      const firstNoUuid = createAccount(50, { uuid: undefined, refreshToken: "no-uuid-1" });
      const secondNoUuid = createAccount(51, { uuid: undefined, refreshToken: "no-uuid-2" });

      const result = deduplicateAccounts([firstNoUuid, secondNoUuid]);

      expect(result.length).toBe(2);
      expect(result.map((account) => account.refreshToken)).toEqual(["no-uuid-1", "no-uuid-2"]);
    });

    test("returns empty array for empty input", () => {
      expect(deduplicateAccounts([])).toEqual([]);
    });
  });

});
