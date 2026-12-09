import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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

describe("in these cases the request-log stores (memory and sqlite) store the key scrubbed (core)", () => {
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

describe("a malformed stored credential is refused at load with an error that names the entry index and field and carries no key text (core)", () => {
  test.each(CASES.map((c) => [c.label, c] as const))("an accounts table holding one malformed token is refused as a set: %s", async (_label, testCase) => {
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

describe("in these cases a persisted account failure message is stored scrubbed (core)", () => {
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

describe("a malformed token is refused on create and update as well (core)", () => {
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

describe("the registry follows the credential lifecycle in both account stores (core)", () => {
  test.each(["memory", "sqlite"] as const)("%s store: after rotations and deletions the registry holds the live credentials and not the rotated-out or deleted ones", async (kind) => {
    vi.resetModules();
    const redact = await import("opencode-multi-account-core");
    const core = await import("../src");
    const store = kind === "memory" ? new core.MemoryAccountStore() : new core.SQLiteAccountStore(join(dir, "lifecycle.db"));
    const ACCOUNTS = 12;
    const live = new Map<string, { access: string; refresh: string }>();
    const goneOrRotated: string[] = [];

    for (let i = 0; i < ACCOUNTS; i += 1) {
      const creds = { access: fabricateKey(48), refresh: fabricateKey(48) };
      const account = await store.create({ provider: "codex", kind: "oauth", credentials: { accessToken: creds.access, refreshToken: creds.refresh } });
      live.set(account.id, creds);
    }
    for (let round = 0; round < 4; round += 1) {
      for (const [id, creds] of live) {
        goneOrRotated.push(creds.access, creds.refresh);
        creds.access = fabricateKey(48);
        creds.refresh = fabricateKey(48);
        await store.update(id, { credentialsPatch: { accessToken: creds.access, refreshToken: creds.refresh } });
      }
    }
    for (const id of [...live.keys()].slice(0, 3)) {
      const creds = live.get(id)!;
      goneOrRotated.push(creds.access, creds.refresh);
      live.delete(id);
      expect(await store.delete(id)).toBe(true);
    }
    await store.list();

    expect(redact.registryStats().entries).toBe(live.size * 2);
    for (const old of goneOrRotated) expect(redact.scrub(old), "a rotated-out or deleted credential must not be retained").toBe(old);
    for (const creds of live.values()) {
      expect(redact.scrub(creds.access)).toBe(redact.REDACTED);
      expect(redact.scrub(creds.refresh)).toBe(redact.REDACTED);
    }
  });
});
