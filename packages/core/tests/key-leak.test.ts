import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { KeyMaterialError } from "opencode-multi-account-core";
import { MemoryAccountStore, MemoryRequestLogStore, SQLiteAccountStore, SQLiteRequestLogStore } from "../src";
import { Database } from "../src/sqlite";
import {
  assertNoKeyIn,
  fabricateKey,
  hostAcceptedMalformedKeyCases,
  malformedKeyCases,
  keyCarryingError,
  nestedCauseError,
  nodeHeaderError,
  serializeEverything,
} from "../../multi-account-core/tests/support/key-fixtures";

const CASES = [...malformedKeyCases(), ...hostAcceptedMalformedKeyCases()];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kyoli-key-leak-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Inserts one account row holding the key (as an operator-edited database
// would) and loads the pool: the load is where a key becomes known to the
// scrubber, whether or not the pool is then refused.
async function loadPoolWithKey(databasePath: string, key: string, id: string, createdAt: string): Promise<unknown> {
  const store = new SQLiteAccountStore(databasePath);
  const raw = new Database(databasePath);
  try {
    raw.query(
      "insert into accounts (id, provider, kind, name, enabled, credentials_json, metadata_json, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, "codex", "oauth", `acct-${id}`, 1, JSON.stringify({ accessToken: key, refreshToken: fabricateKey(40) }), "{}", createdAt, createdAt);
  } finally {
    raw.close();
  }
  return store.list().then(
    (accounts) => ({ loaded: accounts }),
    (error: unknown) => ({ error }),
  );
}

describe("the gateway audit log (request_logs) never stores key material (core)", () => {
  test.each(CASES.map((c) => [c.label, c] as const))("a row whose message and session key carry the key is stored scrubbed (memory and sqlite): %s", async (_label, testCase) => {
    const thrown = testCase.hostRejects ? nestedCauseError(testCase.key) : keyCarryingError(testCase.key);
    const hostMessage = testCase.hostRejects ? nodeHeaderError(`Bearer ${testCase.key}`).message : "";
    const message = `${hostMessage} | ${serializeEverything(thrown)}`;
    await loadPoolWithKey(join(dir, "accounts.db"), testCase.key, "audit-row", "2999-01-01T00:00:00.000Z");
    const input = {
      provider: "codex" as const,
      sessionKey: `fallback:${testCase.key}:model`,
      eventType: "retry" as const,
      message,
    };

    const memory = new MemoryRequestLogStore();
    memory.createRequestLog(input);
    assertNoKeyIn("memory audit log", testCase, JSON.stringify(memory.listRequestLogs()));

    const sqlite = new SQLiteRequestLogStore(join(dir, "logs.db"));
    sqlite.createRequestLog(input);
    assertNoKeyIn("sqlite audit log (listed)", testCase, JSON.stringify(sqlite.listRequestLogs()));

    const raw = new Database(join(dir, "logs.db"));
    try {
      const rows = raw.query("select * from request_logs").all();
      assertNoKeyIn("sqlite audit log (raw rows)", testCase, JSON.stringify(rows));
    } finally {
      raw.close();
    }
  });
});

describe("a malformed stored credential is refused at load, naming the source and index, never the key (core)", () => {
  test.each(CASES.map((c) => [c.label, c] as const))("an accounts table holding one malformed token refuses the whole pool: %s", async (_label, testCase) => {
    const databasePath = join(dir, "accounts.db");
    await new SQLiteAccountStore(databasePath).create({ provider: "codex", kind: "oauth", name: "good-0", credentials: { accessToken: fabricateKey(40), refreshToken: fabricateKey(40) } });
    const failure = (await loadPoolWithKey(databasePath, testCase.key, "bad-row", "2999-01-01T00:00:00.000Z")) as { loaded: unknown } | { error: unknown };

    expect("error" in failure, "the whole pool must be refused, never partially loaded").toBe(true);
    const text = serializeEverything("error" in failure ? failure.error : undefined);
    assertNoKeyIn("load refusal", testCase, text);
    expect(text).toMatch(/index 1\b/);
    expect(text).toContain("accessToken");
  });
});

describe("a persisted account failure message never stores key material (core)", () => {
  test.each(CASES.map((c) => [c.label, c] as const))("lastFailureMessage is scrubbed in the memory and sqlite stores: %s", async (_label, testCase) => {
    await loadPoolWithKey(join(dir, "seed.db"), testCase.key, "seed-row", "2999-01-01T00:00:00.000Z");
    const message = `upstream rejected ${testCase.key}`;
    for (const store of [new MemoryAccountStore(), new SQLiteAccountStore(join(dir, "failures.db"))]) {
      const account = await store.create({ provider: "codex", kind: "oauth", credentials: { accessToken: fabricateKey(40), refreshToken: fabricateKey(40) } });
      const failed = await store.recordFailure(account.id, { status: 500, message });
      assertNoKeyIn("recordFailure result", testCase, JSON.stringify(failed));
      assertNoKeyIn("listed accounts", testCase, JSON.stringify(await store.list()));
    }
  });
});

describe("a malformed token is refused on write as well, so the pool cannot lock itself (core)", () => {
  test.each(CASES.map((c) => [c.label, c] as const))("create and update refuse it with a typed error free of key text: %s", async (_label, testCase) => {
    for (const store of [new MemoryAccountStore(), new SQLiteAccountStore(join(dir, "write-guard.db"))]) {
      const refused = await store
        .create({ provider: "codex", kind: "oauth", credentials: { accessToken: testCase.key, refreshToken: fabricateKey(40) } })
        .then(() => undefined, (error: unknown) => error);
      expect(refused).toBeInstanceOf(KeyMaterialError);
      assertNoKeyIn("create refusal", testCase, serializeEverything(refused));

      const account = await store.create({ provider: "codex", kind: "oauth", credentials: { accessToken: fabricateKey(40), refreshToken: fabricateKey(40) } });
      const patched = await store
        .update(account.id, { credentialsPatch: { refreshToken: testCase.key } })
        .then(() => undefined, (error: unknown) => error);
      expect(patched).toBeInstanceOf(KeyMaterialError);
      assertNoKeyIn("update refusal", testCase, serializeEverything(patched));
    }
  });
});
