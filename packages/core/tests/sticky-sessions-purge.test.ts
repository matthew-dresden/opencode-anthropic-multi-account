import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryStickySessionStore,
  SQLiteStickySessionStore,
  STICKY_SESSION_ERROR_VALUE_MAX_LENGTH,
  STICKY_SESSION_KEY_FINGERPRINT_HEX_CHARS,
  StickySessionCorruptError,
  type StickySessionPurgeInput,
  type StickySessionStore,
  type StickySessionUpsertInput,
} from "../src";
import { Database } from "../src/sqlite";

// B-W7-139: a corrupt (non-canonical) sticky-session updated_at must fail loud
// at purge instead of pinning the session forever, in both stores.

const EXPIRED = "2020-01-01T00:00:00.000Z";
const BASE_INPUT = {
  provider: "codex",
  kind: "oauth",
  sessionKey: "session",
  accountId: "account-a",
} as const satisfies Omit<StickySessionUpsertInput, "key">;

type SeedInput = Omit<StickySessionUpsertInput, "key">;

interface PurgeHarness {
  store: StickySessionStore;
  /** Stores `key` with an arbitrary (possibly corrupt) updated_at, bypassing the store's own writes. */
  seed(key: string, updatedAt: string, overrides?: Partial<SeedInput>): void;
  storedKeys(): string[];
  cleanup(): void;
}

interface SqliteHarness extends PurgeHarness {
  store: SQLiteStickySessionStore;
  dbPath: string;
}

function openSqliteHarness(): SqliteHarness {
  const dir = mkdtempSync(join(tmpdir(), "kyoli-sticky-"));
  const dbPath = join(dir, "kyoli.db");
  const store = new SQLiteStickySessionStore(dbPath);
  return {
    store,
    dbPath,
    seed(key, updatedAt, overrides = {}) {
      store.upsertStickySession({ ...BASE_INPUT, ...overrides, key });
      withRaw(dbPath, (raw) =>
        raw.query("update sticky_sessions set updated_at = ? where key = ?").run(updatedAt, key),
      );
    },
    storedKeys: () => freshStoredKeys(dbPath),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function openMemoryHarness(): PurgeHarness {
  const store = new MemoryStickySessionStore();
  const sessions = (store as unknown as { sessions: Map<string, { updatedAt: string }> }).sessions;
  return {
    store,
    seed(key, updatedAt, overrides = {}) {
      store.upsertStickySession({ ...BASE_INPUT, ...overrides, key });
      const session = sessions.get(key);
      if (!session) throw new Error(`test setup: no sticky session ${key}`);
      session.updatedAt = updatedAt;
    },
    storedKeys: () =>
      store
        .listStickySessions()
        .map((session) => session.key)
        .sort(),
    cleanup: () => undefined,
  };
}

function withRaw<T>(dbPath: string, run: (raw: Database) => T): T {
  const raw = new Database(dbPath);
  try {
    return run(raw);
  } finally {
    raw.close();
  }
}

/** Reads the table through a brand-new connection: only committed state is visible. */
function freshStoredKeys(dbPath: string): string[] {
  return withRaw(dbPath, (raw) =>
    (raw.query("select key from sticky_sessions order by key").all() as Array<{ key: string }>).map(
      (row) => row.key,
    ),
  );
}

function freshRowCount(dbPath: string): number {
  return withRaw(
    dbPath,
    (raw) => (raw.query("select count(*) as n from sticky_sessions").get() as { n: number }).n,
  );
}

/** Inserts `count` rows with the given updated_at in a single transaction. */
function bulkInsert(dbPath: string, prefix: string, count: number, updatedAt: string): void {
  withRaw(dbPath, (raw) => {
    const insert = raw.query(
      `insert into sticky_sessions (
        key, provider, kind, session_key, account_id, created_at, updated_at
      ) values (?, 'codex', 'oauth', 'session', 'account-a', ?, ?)`,
    );
    raw.exec("begin");
    for (let index = 0; index < count; index += 1) {
      insert.run(`${prefix}-${String(index).padStart(6, "0")}`, EXPIRED, updatedAt);
    }
    raw.exec("commit");
  });
}

/** Runs the purge exactly once and returns the typed corrupt error; fails if nothing was thrown. */
function purgeCorruptError(
  store: StickySessionStore,
  input?: StickySessionPurgeInput,
): StickySessionCorruptError {
  let returned: number;
  try {
    returned = store.purgeStickySessions(input);
  } catch (error) {
    expect(error).toBeInstanceOf(StickySessionCorruptError);
    return error as StickySessionCorruptError;
  }
  throw new Error(`purgeStickySessions did not throw; it returned ${returned}`);
}

const STORES: Array<{ name: string; open: () => PurgeHarness }> = [
  { name: "SQLiteStickySessionStore", open: openSqliteHarness },
  { name: "MemoryStickySessionStore", open: openMemoryHarness },
];

describe("sticky-session purge constants", () => {
  it("bounds error text at exactly 64 characters", () => {
    expect(STICKY_SESSION_ERROR_VALUE_MAX_LENGTH).toBe(64);
  });
});

describe.each(STORES)("$name purge with a corrupt updated_at (B-W7-139)", ({ open }) => {
  function withHarness(run: (harness: PurgeHarness) => void): void {
    const harness = open();
    try {
      run(harness);
    } finally {
      harness.cleanup();
    }
  }

  describe("typed error contract", () => {
    it("throws StickySessionCorruptError naming the key instead of pinning the row forever", () => {
      withHarness(({ store, seed, storedKeys }) => {
        seed("codex:oauth:corrupt", "garbage");

        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.name).toBe("StickySessionCorruptError");
        expect(error.component).toBe("sticky-sessions");
        expect(error.key).toBe("codex:oauth:corrupt");
        expect(error.updatedAt).toBe("garbage");
        expect(error.corruptCount).toBe(1);
        expect(error.purged).toBe(0);
        expect(error.message.startsWith("sticky-sessions: corrupt updated_at ")).toBe(true);
        expect(error.message).toContain('"garbage" on sticky session "codex:oauth:corrupt"');
        expect(error.message).toContain("0 valid expired row(s) were purged before this failure");
        expect(error.message).not.toContain("more corrupt");
        expect(error.message).toContain("delete or repair the named row");
        // Store-neutral remediation: the core store API, never a gateway route.
        expect(error.message).toContain("deleteStickySession(key)");
        expect(error.message).toContain("ISO-8601");
        expect(error.message).not.toContain("/admin");
        // The corrupt row is left in place for the operator to inspect.
        expect(storedKeys()).toEqual(["codex:oauth:corrupt"]);
        expect(store.getStickySession("codex:oauth:corrupt")?.updatedAt).toBe("garbage");
      });
    });

    it("hashes firstKeyFingerprint over the full key, never the truncated form", () => {
      withHarness(({ store, seed }) => {
        // 19 + 60 = 79 characters, past the 64-character error truncation: the
        // fingerprint must still match the full key or the documented
        // hash-and-match remediation finds nothing.
        const fullKey = `codex:oauth:header:${"k".repeat(60)}`;
        seed(fullKey, "garbage");

        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.key.endsWith("...")).toBe(true);
        expect(error.firstKeyFingerprint).toBe(
          createHash("sha256").update(fullKey).digest("hex").slice(0, STICKY_SESSION_KEY_FINGERPRINT_HEX_CHARS),
        );
        expect(error.firstKeyFingerprint).not.toBe(
          createHash("sha256").update(error.key).digest("hex").slice(0, STICKY_SESSION_KEY_FINGERPRINT_HEX_CHARS),
        );
      });
    });

    it("purges the valid expired rows first, keeps fresh rows, then throws for the corrupt row", () => {
      withHarness(({ store, seed, storedKeys }) => {
        seed("codex:oauth:expired", EXPIRED);
        store.upsertStickySession({ ...BASE_INPUT, key: "codex:oauth:fresh" });
        seed("codex:oauth:corrupt", "garbage");

        const error = purgeCorruptError(store, { maxAgeSeconds: 3600 });
        expect(error.key).toBe("codex:oauth:corrupt");
        expect(error.corruptCount).toBe(1);
        expect(error.purged).toBe(1);
        expect(error.message).toContain("1 valid expired row(s) were purged");
        expect(storedKeys()).toEqual(["codex:oauth:corrupt", "codex:oauth:fresh"]);
      });
    });

    it("returns the plain purged count when nothing is corrupt and keeps fresh rows", () => {
      withHarness(({ store, seed, storedKeys }) => {
        seed("expired-a", EXPIRED);
        seed("expired-b", EXPIRED);
        store.upsertStickySession({ ...BASE_INPUT, key: "fresh" });

        expect(store.purgeStickySessions({ maxAgeSeconds: 3600 })).toBe(2);
        expect(storedKeys()).toEqual(["fresh"]);
        expect(store.purgeStickySessions({ maxAgeSeconds: 3600 })).toBe(0);
        expect(storedKeys()).toEqual(["fresh"]);
      });
    });

    it("reports every corrupt row: count, the lowest key, and the 'N more' text", () => {
      withHarness(({ store, seed, storedKeys }) => {
        // Inserted out of key order so first-by-scan differs from first-by-key.
        seed("codex:oauth:b-corrupt", "second");
        seed("codex:oauth:a-corrupt", "first");
        seed("codex:oauth:expired", EXPIRED);

        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.corruptCount).toBe(2);
        expect(error.key).toBe("codex:oauth:a-corrupt");
        expect(error.updatedAt).toBe("first");
        expect(error.purged).toBe(1);
        expect(error.message).toContain("(and 1 more corrupt row(s))");
        expect(error.message).toContain("1 valid expired row(s) were purged");
        expect(storedKeys()).toEqual(["codex:oauth:a-corrupt", "codex:oauth:b-corrupt"]);
      });
    });

    it("names the lowest key even when key order disagrees with updated_at order", () => {
      withHarness(({ store, seed }) => {
        seed("m-key", "mmm");
        seed("b-key", "aaa");
        seed("a-key", "zzz");

        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.corruptCount).toBe(3);
        expect(error.key).toBe("a-key");
        expect(error.updatedAt).toBe("zzz");
        expect(error.message).toContain("(and 2 more corrupt row(s))");
      });
    });

    it("treats a non-canonical date text as corrupt even when it sorts below the cutoff", () => {
      withHarness(({ store, seed, storedKeys }) => {
        seed("codex:oauth:loose", "2020-01-01");

        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.key).toBe("codex:oauth:loose");
        expect(storedKeys()).toEqual(["codex:oauth:loose"]);
      });
    });
  });

  describe("bounded error text", () => {
    const MAX = STICKY_SESSION_ERROR_VALUE_MAX_LENGTH;

    it("leaves a value of exactly the maximum length untouched and ellipsizes one char more once", () => {
      withHarness(({ store, seed }) => {
        seed("exact-value", "v".repeat(MAX));
        const exact = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(exact.updatedAt).toBe("v".repeat(MAX));
        expect(exact.message).not.toContain("...");
      });
      withHarness(({ store, seed }) => {
        seed("over-value", "v".repeat(MAX + 1));
        const over = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(over.updatedAt).toBe(`${"v".repeat(MAX)}...`);
        expect(over.message).toContain(`"${"v".repeat(MAX)}..."`);
        expect(over.message).not.toContain("....");
      });
    });

    it("leaves a key of exactly the maximum length untouched and ellipsizes one char more once", () => {
      withHarness(({ store, seed }) => {
        const exactKey = "k".repeat(MAX);
        seed(exactKey, "garbage");
        const exact = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(exact.key).toBe(exactKey);
        expect(exact.message).not.toContain("...");
      });
      withHarness(({ store, seed }) => {
        const longKey = `codex:oauth:${"k".repeat(500)}`;
        seed(longKey, "garbage");
        const over = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(over.key).toBe(`${longKey.slice(0, MAX)}...`);
        expect(over.message).toContain(over.key);
        expect(over.message).not.toContain(longKey);
      });
    });

    it("bounds a very long corrupt value to the exact bounded form", () => {
      withHarness(({ store, seed }) => {
        seed("long-value", `x${"y".repeat(5000)}`);
        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.updatedAt).toBe(`x${"y".repeat(MAX - 1)}...`);
        expect(error.message.length).toBeLessThan(600);
      });
    });
  });

  describe("scope filter (provider, kind, accountId)", () => {
    // Every row is expired and valid, so only the scope decides what purges.
    const ROWS: Array<[key: string, overrides: Partial<SeedInput>]> = [
      ["all-three", {}],
      ["provider-kind-only", { accountId: "account-b" }],
      ["provider-only", { kind: "prompt_cache", accountId: "account-b" }],
      ["kind-account-only", { provider: "claude-code" }],
      ["account-only", { provider: "claude-code", kind: "prompt_cache" }],
      ["kind-only", { provider: "claude-code", accountId: "account-b" }],
      ["none", { provider: "claude-code", kind: "prompt_cache", accountId: "account-b" }],
    ];
    const ALL_KEYS = ROWS.map(([key]) => key).sort();

    interface ScopeCase {
      label: string;
      input: StickySessionPurgeInput;
      purged: string[];
    }
    const scopeCases: ScopeCase[] = [
      {
        label: "provider",
        input: { provider: "codex" },
        purged: ["all-three", "provider-kind-only", "provider-only"],
      },
      {
        label: "kind",
        input: { kind: "oauth" },
        purged: ["all-three", "provider-kind-only", "kind-account-only", "kind-only"],
      },
      {
        label: "accountId",
        input: { accountId: "account-a" },
        purged: ["all-three", "kind-account-only", "account-only"],
      },
      {
        label: "provider + kind",
        input: { provider: "codex", kind: "oauth" },
        purged: ["all-three", "provider-kind-only"],
      },
      {
        label: "provider + accountId",
        input: { provider: "codex", accountId: "account-a" },
        purged: ["all-three"],
      },
      {
        label: "kind + accountId",
        input: { kind: "oauth", accountId: "account-a" },
        purged: ["all-three", "kind-account-only"],
      },
      {
        label: "provider + kind + accountId",
        input: { provider: "codex", kind: "oauth", accountId: "account-a" },
        purged: ["all-three"],
      },
    ];

    function seedScopeRows(seed: PurgeHarness["seed"]): void {
      for (const [key, overrides] of ROWS) seed(key, EXPIRED, overrides);
    }

    it.each(scopeCases)("purges only the expired rows matching $label", ({ input, purged }) => {
      withHarness(({ store, seed, storedKeys }) => {
        seedScopeRows(seed);

        expect(store.purgeStickySessions({ maxAgeSeconds: 3600, ...input })).toBe(purged.length);
        expect(storedKeys()).toEqual(ALL_KEYS.filter((key) => !purged.includes(key)));
      });
    });

    it.each(scopeCases)(
      "with a corrupt in-scope row present, still purges only the expired rows matching $label",
      ({ input, purged }) => {
        withHarness(({ store, seed, storedKeys }) => {
          seedScopeRows(seed);
          seed("in-scope-corrupt", "garbage");
          seed("out-of-scope-corrupt", "garbage", {
            provider: "claude-code",
            kind: "prompt_cache",
            accountId: "account-b",
          });

          const error = purgeCorruptError(store, { maxAgeSeconds: 3600, ...input });
          expect(error.key).toBe("in-scope-corrupt");
          expect(error.corruptCount).toBe(1);
          expect(error.purged).toBe(purged.length);
          expect(storedKeys()).toEqual(
            [...ALL_KEYS.filter((key) => !purged.includes(key)), "in-scope-corrupt", "out-of-scope-corrupt"].sort(),
          );
        });
      },
    );

    it("ignores a corrupt row outside the scope entirely", () => {
      withHarness(({ store, seed, storedKeys }) => {
        seed("in-scope", EXPIRED);
        seed("out-of-scope-corrupt", "garbage", { provider: "claude-code" });

        expect(store.purgeStickySessions({ maxAgeSeconds: 0, provider: "codex" })).toBe(1);
        expect(storedKeys()).toEqual(["out-of-scope-corrupt"]);
      });
    });
  });

  describe("age cutoff", () => {
    const FIXED_NOW_MS = Date.UTC(2030, 5, 15, 12, 0, 0, 0);
    const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

    afterEach(() => {
      vi.useRealTimers();
    });

    const cutoffCases: Array<{ label: string; input: StickySessionPurgeInput; ageMs: number }> = [
      { label: "an explicit maxAgeSeconds", input: { maxAgeSeconds: 3600 }, ageMs: 3_600_000 },
      { label: "the default 7-day age", input: {}, ageMs: DEFAULT_MAX_AGE_MS },
      { label: "maxAgeSeconds 0", input: { maxAgeSeconds: 0 }, ageMs: 0 },
      { label: "a negative maxAgeSeconds (clamped to 0)", input: { maxAgeSeconds: -100 }, ageMs: 0 },
    ];

    it.each(cutoffCases)(
      "purges updated_at exactly at the cutoff and keeps one millisecond newer ($label)",
      ({ input, ageMs }) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(FIXED_NOW_MS);
        withHarness(({ store, seed, storedKeys }) => {
          seed("at-cutoff", new Date(FIXED_NOW_MS - ageMs).toISOString());
          seed("older", new Date(FIXED_NOW_MS - ageMs - 1).toISOString());
          seed("one-ms-newer", new Date(FIXED_NOW_MS - ageMs + 1).toISOString());
          seed("future", new Date(FIXED_NOW_MS + 50_000).toISOString());

          expect(store.purgeStickySessions(input)).toBe(2);
          expect(storedKeys()).toEqual(["future", "one-ms-newer"]);
        });
      },
    );
  });
});

describe("SQLiteStickySessionStore purge internals (B-W7-139)", () => {
  function withSqlite(run: (harness: SqliteHarness) => void): void {
    const harness = openSqliteHarness();
    try {
      run(harness);
    } finally {
      harness.cleanup();
    }
  }

  describe("chunked deletes", () => {
    it.each([499, 500, 501, 1000, 1001])(
      "purges all %i valid expired rows across the delete chunks",
      (total) => {
        withSqlite(({ store, dbPath }) => {
          bulkInsert(dbPath, "valid", total, EXPIRED);

          expect(store.purgeStickySessions({ maxAgeSeconds: 0 })).toBe(total);
          expect(freshRowCount(dbPath)).toBe(0);
        });
      },
    );

    it("reports every valid row purged across chunks when corrupt rows are also present", () => {
      withSqlite(({ store, dbPath }) => {
        bulkInsert(dbPath, "valid", 1001, EXPIRED);
        bulkInsert(dbPath, "corrupt", 2, "garbage");

        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.purged).toBe(1001);
        expect(error.corruptCount).toBe(2);
        expect(error.key).toBe("corrupt-000000");
        expect(freshStoredKeys(dbPath)).toEqual(["corrupt-000000", "corrupt-000001"]);
      });
    });

    it("purges more valid rows than SQLite's bound-variable limit in one call", () => {
      withSqlite(({ store, dbPath }) => {
        const total = 33_000;
        bulkInsert(dbPath, "valid", total, EXPIRED);

        expect(store.purgeStickySessions({ maxAgeSeconds: 0 })).toBe(total);
        expect(freshRowCount(dbPath)).toBe(0);
      });
    });

    it("surfaces the typed error and still purges valid rows when corrupt rows exceed the variable limit", () => {
      withSqlite(({ store, dbPath }) => {
        const corruptRows = 33_000;
        bulkInsert(dbPath, "corrupt", corruptRows, "garbage");
        bulkInsert(dbPath, "valid", 1, EXPIRED);

        const error = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(error.corruptCount).toBe(corruptRows);
        expect(error.key).toBe("corrupt-000000");
        expect(error.purged).toBe(1);
        expect(freshRowCount(dbPath)).toBe(corruptRows);
      });
    });
  });

  describe("commit", () => {
    it("a fresh connection sees the purge committed, and a second purge on the same store works", () => {
      withSqlite(({ store, seed, dbPath }) => {
        seed("expired-a", EXPIRED);
        seed("expired-b", EXPIRED);

        expect(store.purgeStickySessions({ maxAgeSeconds: 0 })).toBe(2);
        expect(freshStoredKeys(dbPath)).toEqual([]);

        seed("expired-c", EXPIRED);
        expect(store.purgeStickySessions({ maxAgeSeconds: 0 })).toBe(1);
        expect(freshStoredKeys(dbPath)).toEqual([]);
      });
    });

    it("commits the valid deletes before throwing for the corrupt row, and a second purge works", () => {
      withSqlite(({ store, seed, dbPath }) => {
        seed("expired-a", EXPIRED);
        seed("corrupt-a", "garbage");

        const first = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(first.purged).toBe(1);
        // Only committed state is visible to a fresh connection.
        expect(freshStoredKeys(dbPath)).toEqual(["corrupt-a"]);

        seed("expired-b", EXPIRED);
        const second = purgeCorruptError(store, { maxAgeSeconds: 0 });
        expect(second.purged).toBe(1);
        expect(freshStoredKeys(dbPath)).toEqual(["corrupt-a"]);
      });
    });
  });

  describe("transaction safety", () => {
    it("rolls the transaction back when the delete fails: the original error propagates and a later purge works", () => {
      withSqlite(({ store, seed, dbPath }) => {
        seed("expired-a", EXPIRED);
        withRaw(dbPath, (raw) =>
          raw.exec(`
            create trigger forced_delete_failure before delete on sticky_sessions
            begin select raise(abort, 'forced delete failure'); end;
          `),
        );

        expect(() => store.purgeStickySessions({ maxAgeSeconds: 0 })).toThrow("forced delete failure");
        expect(freshStoredKeys(dbPath)).toEqual(["expired-a"]);

        withRaw(dbPath, (raw) => raw.exec("drop trigger forced_delete_failure"));
        // A connection left inside the failed transaction would reject this
        // with "cannot start a transaction within a transaction".
        expect(store.purgeStickySessions({ maxAgeSeconds: 0 })).toBe(1);
        expect(freshStoredKeys(dbPath)).toEqual([]);
      });
    });

    it("a failing rollback never masks the original error and its text is logged", () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        withSqlite(({ store, seed, dbPath }) => {
          seed("expired-a", EXPIRED);
          // raise(rollback) ends the transaction itself, so the store's own
          // rollback then fails with "no transaction is active".
          withRaw(dbPath, (raw) =>
            raw.exec(`
              create trigger forced_rollback before delete on sticky_sessions
              begin select raise(rollback, 'forced delete failure'); end;
            `),
          );

          expect(() => store.purgeStickySessions({ maxAgeSeconds: 0 })).toThrow("forced delete failure");
          expect(logged).toHaveBeenCalledTimes(1);
          const message = String(logged.mock.calls[0]?.[0]);
          expect(message).toContain("sticky-sessions: rollback after a failed purge also failed");
          expect(message).toContain("cannot rollback - no transaction is active");
        });
      } finally {
        logged.mockRestore();
      }
    });
  });
});
