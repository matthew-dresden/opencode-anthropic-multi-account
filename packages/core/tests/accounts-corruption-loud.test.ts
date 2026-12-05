import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteError } from "better-sqlite3";
import { CorruptAccountRowError, SQLiteAccountStore } from "../src";
import { Database } from "../src/sqlite";

const LEGACY_ACCOUNTS_SCHEMA = `
  create table if not exists accounts (
    id text primary key,
    provider text not null,
    kind text not null,
    name text not null,
    enabled integer not null,
    credentials_json text not null,
    metadata_json text not null,
    created_at text not null,
    updated_at text not null
  );
`;

function insertLegacyAccountRow(
  db: Database,
  id: string,
  provider = "claude-code",
): void {
  db.query(
    `insert into accounts (
      id, provider, kind, name, enabled, credentials_json, metadata_json,
      created_at, updated_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, provider, "oauth", `acct-${id}`, 1, "{}", "{}", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
}

async function corruptColumn(
  store: SQLiteAccountStore,
  databasePath: string,
  accountId: string,
  column: "credentials_json" | "metadata_json",
  value: string,
): Promise<void> {
  const raw = new Database(databasePath);
  try {
    raw.query(`update accounts set ${column} = ? where id = ?`).run(value, accountId);
  } finally {
    raw.close();
  }
  // Force the store to observe the corruption through its own read path.
  await store.get(accountId).then(
    () => undefined,
    () => undefined,
  );
}

describe("B-W7-35: corrupt account rows fail typed and loud, never coerced to {}", () => {
  test("a corrupt credentials_json row fails typed on list() naming the account and the parse error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-corrupt-credentials-list-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({
        provider: "claude-code",
        kind: "oauth",
        credentials: { accessToken: "at-1", refreshToken: "rt-1" },
      });
      await corruptColumn(store, databasePath, account.id, "credentials_json", '{"accessToken": "at-1"');

      const failure = await store.list().then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure, "a corrupt row must fail, never load with coerced credentials").toBeInstanceOf(
        CorruptAccountRowError,
      );
      const corrupt = failure as CorruptAccountRowError;
      expect(corrupt.accountId).toBe(account.id);
      expect(corrupt.field).toBe("credentials_json");
      expect(corrupt.message).toContain(account.id);
      expect(corrupt.message).toContain("credentials_json");
      expect(corrupt.cause).toBeInstanceOf(SyntaxError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a corrupt credentials_json row fails typed on get() naming the account and the parse error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-corrupt-credentials-get-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({ provider: "codex", kind: "oauth" });
      await corruptColumn(store, databasePath, account.id, "credentials_json", "not json at all");

      const failure = await store.get(account.id).then(
        (record) => record,
        (error: unknown) => error,
      );

      expect(failure, "a corrupt row must fail, never load with coerced credentials").toBeInstanceOf(
        CorruptAccountRowError,
      );
      const corrupt = failure as CorruptAccountRowError;
      expect(corrupt.accountId).toBe(account.id);
      expect(corrupt.provider).toBe("codex");
      expect(corrupt.kind).toBe("oauth");
      expect(corrupt.field).toBe("credentials_json");
      expect(corrupt.cause).toBeInstanceOf(SyntaxError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a corrupt metadata_json row fails typed on listByProvider() naming the account and the parse error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-corrupt-metadata-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({
        provider: "claude-code",
        kind: "oauth",
        metadata: { email: "person@example.test" },
      });
      await corruptColumn(store, databasePath, account.id, "metadata_json", '{"email": ');

      const failure = await store.listByProvider("claude-code").then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure, "a corrupt row must fail, never load with coerced metadata").toBeInstanceOf(
        CorruptAccountRowError,
      );
      const corrupt = failure as CorruptAccountRowError;
      expect(corrupt.accountId).toBe(account.id);
      expect(corrupt.field).toBe("metadata_json");
      expect(corrupt.message).toContain(account.id);
      expect(corrupt.message).toContain("metadata_json");
      expect(corrupt.cause).toBeInstanceOf(SyntaxError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a well-formed but non-object credentials_json value fails typed instead of coercing to {}", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-nonobject-credentials-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({ provider: "codex", kind: "oauth" });
      await corruptColumn(store, databasePath, account.id, "credentials_json", "[1, 2, 3]");

      const failure = await store.get(account.id).then(
        (record) => record,
        (error: unknown) => error,
      );

      expect(failure, "a json array row must fail, never coerce to {}").toBeInstanceOf(
        CorruptAccountRowError,
      );
      const corrupt = failure as CorruptAccountRowError;
      expect(corrupt.accountId).toBe(account.id);
      expect(corrupt.field).toBe("credentials_json");
      expect(corrupt.message).toContain("array");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("healthy rows still load unchanged: no false positives on valid credentials and metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-healthy-rows-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({
        provider: "claude-code",
        kind: "oauth",
        credentials: { accessToken: "at-healthy" },
        metadata: { email: "healthy@example.test" },
      });

      const loaded = await store.get(account.id);
      expect(loaded?.credentials).toEqual({ accessToken: "at-healthy" });
      expect(loaded?.metadata).toEqual({ email: "healthy@example.test" });
      expect(await store.list()).toHaveLength(1);
      expect(await store.listByProvider("claude-code")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("security loop: the corrupt-row parse cause is redacted - parser messages embed payload windows", () => {
  test("a credential-shaped corrupt payload leaks no payload fragment through message or cause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-cause-redaction-mid-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({ provider: "claude-code", kind: "oauth" });
      await corruptColumn(
        store,
        databasePath,
        account.id,
        "credentials_json",
        '{"accessToken": "sk-1a2b3c4d", "x": ##}',
      );

      const failure = await store.get(account.id).then(
        (record) => record,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(CorruptAccountRowError);
      const corrupt = failure as CorruptAccountRowError;
      const causeMessage = corrupt.cause instanceof Error ? corrupt.cause.message : "";
      for (const fragment of ["sk-", "accessToken", "##", "1a2b3c4d"]) {
        expect(
          corrupt.message,
          `error.message must not leak the payload fragment ${JSON.stringify(fragment)}`,
        ).not.toContain(fragment);
        expect(
          causeMessage,
          `cause.message must not leak the payload fragment ${JSON.stringify(fragment)}`,
        ).not.toContain(fragment);
      }
      expect(corrupt.message).toContain(account.id);
      expect(corrupt.message).toContain("credentials_json");
      expect(corrupt.cause).toBeInstanceOf(SyntaxError);
      // Position is carried only when the parser provides one; V8's
      // "Unexpected token" failures for this payload expose no position,
      // so the redacted cause falls back to the static phrase.
      expect(causeMessage, "the redacted cause still carries the parse-failure fact (position when extractable)").toMatch(
        /^JSON parse failed( \(invalid JSON\)| at position \d+)?$/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("payload text cannot masquerade as a parse position: a cell reading 'position 4242' echoes no digits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-cause-redaction-attack-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({ provider: "codex", kind: "oauth" });
      await corruptColumn(store, databasePath, account.id, "credentials_json", "position 4242");

      const failure = await store.get(account.id).then(
        (record) => record,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(CorruptAccountRowError);
      const corrupt = failure as CorruptAccountRowError;
      const causeMessage = corrupt.cause instanceof Error ? corrupt.cause.message : "";
      // The payload itself contains "position 4242"; a position extraction
      // that can match payload text would echo 4242 as if the parser had
      // reported it. Only parser-tail positions may survive.
      expect(
        corrupt.message,
        "error.message must not echo payload digits as a parse position",
      ).not.toContain("4242");
      expect(
        causeMessage,
        "cause.message must not echo payload digits as a parse position",
      ).not.toContain("4242");
      expect(corrupt.cause).toBeInstanceOf(SyntaxError);
      expect(causeMessage).toMatch(/^JSON parse failed( \(invalid JSON\)| at position \d+)?$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a parse failure whose parser message carries a position keeps the position, redacted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-cause-redaction-pos-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({ provider: "codex", kind: "oauth" });
      await corruptColumn(
        store,
        databasePath,
        account.id,
        "credentials_json",
        '{accessToken: "sk-1a2b3c4d"}',
      );

      const failure = await store.get(account.id).then(
        (record) => record,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(CorruptAccountRowError);
      const corrupt = failure as CorruptAccountRowError;
      const causeMessage = corrupt.cause instanceof Error ? corrupt.cause.message : "";
      for (const fragment of ["sk-", "accessToken", "1a2b3c4d"]) {
        expect(
          corrupt.message,
          `error.message must not leak the payload fragment ${JSON.stringify(fragment)}`,
        ).not.toContain(fragment);
        expect(
          causeMessage,
          `cause.message must not leak the payload fragment ${JSON.stringify(fragment)}`,
        ).not.toContain(fragment);
      }
      expect(corrupt.cause).toBeInstanceOf(SyntaxError);
      expect(causeMessage, "the extracted position survives redaction").toBe(
        "JSON parse failed at position 1",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a leading-token parse failure embeds no payload start through message or cause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-cause-redaction-lead-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const store = new SQLiteAccountStore(databasePath);
      const account = await store.create({ provider: "codex", kind: "oauth" });
      await corruptColumn(store, databasePath, account.id, "credentials_json", "sk-1a2b3c4d");

      const failure = await store.get(account.id).then(
        (record) => record,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(CorruptAccountRowError);
      const corrupt = failure as CorruptAccountRowError;
      const causeMessage = corrupt.cause instanceof Error ? corrupt.cause.message : "";
      for (const fragment of ["sk-", "1a2b3c4d"]) {
        expect(
          corrupt.message,
          `error.message must not leak the payload fragment ${JSON.stringify(fragment)}`,
        ).not.toContain(fragment);
        expect(
          causeMessage,
          `cause.message must not leak the payload fragment ${JSON.stringify(fragment)}`,
        ).not.toContain(fragment);
      }
      expect(corrupt.cause).toBeInstanceOf(SyntaxError);
      expect(causeMessage, "the redacted cause still carries the parse-failure fact").toMatch(
        /^JSON parse failed/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("B-W7-36: a blocked schema migration propagates loud - no bare catch over ALTER TABLE", () => {
  // The store's better-sqlite3 connection uses its default 5000ms
  // busy_timeout before the blocked ALTER TABLE surfaces SQLITE_BUSY, so
  // this test must be allowed to wait that contention out.
  test("a locked database fails the store construction loud with SQLITE_BUSY instead of silently skipping the migration", { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-locked-migration-"));
    let seed: Database | undefined;
    try {
      const databasePath = join(dir, "kyoli.db");
      seed = new Database(databasePath);
      seed.exec(LEGACY_ACCOUNTS_SCHEMA);
      insertLegacyAccountRow(seed, "locked-row-1");

      // Hold a write transaction from another connection: the ALTER TABLE
      // migrations the store constructor needs cannot commit.
      seed.exec("begin immediate");
      insertLegacyAccountRow(seed, "locked-row-2");

      let thrown: unknown;
      try {
        new SQLiteAccountStore(databasePath);
        thrown = undefined;
      } catch (error) {
        thrown = error;
      }

      expect(thrown, "a locked database must fail the migration loud, never be swallowed").toBeInstanceOf(
        SqliteError,
      );
      expect((thrown as InstanceType<typeof SqliteError>).code).toBe("SQLITE_BUSY");

      seed.exec("rollback");
      seed.close();
      seed = undefined;

      // With the lock released the migration must complete loud-free.
      const store = new SQLiteAccountStore(databasePath);
      const loaded = await store.get("locked-row-1");
      expect(loaded?.id).toBe("locked-row-1");
    } finally {
      seed?.query("rollback").run();
      seed?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a legacy-schema database migrates cleanly when no lock is held: the columns actually appear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-legacy-migration-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const seed = new Database(databasePath);
      seed.exec(LEGACY_ACCOUNTS_SCHEMA);
      insertLegacyAccountRow(seed, "legacy-row-1");
      seed.close();

      const store = new SQLiteAccountStore(databasePath);
      const columns = new Set(
        (new Database(databasePath).query("pragma table_info(accounts)").all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      );
      expect(columns.has("failure_count")).toBe(true);
      expect(columns.has("consecutive_auth_failures")).toBe(true);
      expect(columns.has("reauth_required_reason")).toBe(true);

      const loaded = await store.get("legacy-row-1");
      expect(loaded?.id).toBe("legacy-row-1");
      expect(loaded?.failureCount).toBe(0);
      expect(loaded?.enabled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reopening a fully migrated database stays clean: the steady state needs no ALTER TABLE", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyoli-reopen-steady-"));
    try {
      const databasePath = join(dir, "kyoli.db");
      const first = new SQLiteAccountStore(databasePath);
      const account = await first.create({
        provider: "codex",
        kind: "oauth",
        credentials: { apiKey: "key-1" },
      });

      const second = new SQLiteAccountStore(databasePath);
      const loaded = await second.get(account.id);
      expect(loaded?.credentials).toEqual({ apiKey: "key-1" });
      expect(await second.list()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
