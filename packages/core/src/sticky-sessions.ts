import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AccountKind } from "./accounts";
import { defaultDatabasePath } from "./accounts";
import type { ProviderId } from "./index";
import { Database } from "./sqlite";

export type StickySessionKind = AccountKind | "any" | "codex_session" | "prompt_cache";

export interface StickySessionRecord {
  key: string;
  provider: ProviderId;
  kind: StickySessionKind;
  sessionKey: string;
  accountId: string;
  createdAt: string;
  updatedAt: string;
}

export interface StickySessionUpsertInput {
  key: string;
  provider: ProviderId;
  kind: StickySessionKind;
  sessionKey: string;
  accountId: string;
}

export interface StickySessionRegistry {
  listStickySessions(): StickySessionRecord[];
  deleteStickySession(key: string): boolean;
  clearStickySessions(): number;
  purgeStickySessions(input?: StickySessionPurgeInput): number;
}

export interface StickySessionStore extends StickySessionRegistry {
  getStickySession(key: string): StickySessionRecord | undefined;
  upsertStickySession(input: StickySessionUpsertInput): StickySessionRecord;
}

export interface StickySessionPurgeInput {
  maxAgeSeconds?: number;
  provider?: ProviderId;
  kind?: StickySessionKind;
  accountId?: string;
}

export class MemoryStickySessionStore implements StickySessionStore {
  private readonly sessions = new Map<string, StickySessionRecord>();

  listStickySessions(): StickySessionRecord[] {
    return [...this.sessions.values()]
      .map((session) => ({ ...session }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getStickySession(key: string): StickySessionRecord | undefined {
    const session = this.sessions.get(key);
    return session ? { ...session } : undefined;
  }

  upsertStickySession(input: StickySessionUpsertInput): StickySessionRecord {
    const existing = this.sessions.get(input.key);
    const now = new Date().toISOString();
    const session = {
      ...input,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.sessions.set(input.key, session);
    return { ...session };
  }

  deleteStickySession(key: string): boolean {
    return this.sessions.delete(key);
  }

  clearStickySessions(): number {
    const count = this.sessions.size;
    this.sessions.clear();
    return count;
  }

  purgeStickySessions(input: StickySessionPurgeInput = {}): number {
    const cutoffMs = Date.now() - Math.max(0, input.maxAgeSeconds ?? 7 * 24 * 60 * 60) * 1000;
    let deleted = 0;

    for (const session of this.sessions.values()) {
      if (input.provider && session.provider !== input.provider) continue;
      if (input.kind && session.kind !== input.kind) continue;
      if (input.accountId && session.accountId !== input.accountId) continue;
      if (new Date(session.updatedAt).getTime() > cutoffMs) continue;
      if (this.sessions.delete(session.key)) deleted += 1;
    }

    return deleted;
  }
}

export class SQLiteStickySessionStore implements StickySessionStore {
  private readonly db: Database;

  constructor(path = defaultDatabasePath()) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec(`
      create table if not exists sticky_sessions (
        key text primary key,
        provider text not null,
        kind text not null,
        session_key text not null,
        account_id text not null,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_sticky_sessions_account_id on sticky_sessions(account_id);
      create index if not exists idx_sticky_sessions_provider on sticky_sessions(provider);
      create index if not exists idx_sticky_sessions_updated_at on sticky_sessions(updated_at);
    `);
  }

  listStickySessions(): StickySessionRecord[] {
    const rows = this.db
      .query("select * from sticky_sessions order by updated_at desc")
      .all() as StickySessionRow[];
    return rows.map(rowToStickySession);
  }

  getStickySession(key: string): StickySessionRecord | undefined {
    const row = this.db
      .query("select * from sticky_sessions where key = ?")
      .get(key) as StickySessionRow | null;
    return row ? rowToStickySession(row) : undefined;
  }

  upsertStickySession(input: StickySessionUpsertInput): StickySessionRecord {
    const existing = this.getStickySession(input.key);
    const now = new Date().toISOString();
    const session: StickySessionRecord = {
      ...input,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.db
      .query(
        `insert into sticky_sessions (
          key, provider, kind, session_key, account_id, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?)
        on conflict(key) do update set
          provider = excluded.provider,
          kind = excluded.kind,
          session_key = excluded.session_key,
          account_id = excluded.account_id,
          updated_at = excluded.updated_at`,
      )
      .run(
        session.key,
        session.provider,
        session.kind,
        session.sessionKey,
        session.accountId,
        session.createdAt,
        session.updatedAt,
      );

    return session;
  }

  deleteStickySession(key: string): boolean {
    const result = this.db.query("delete from sticky_sessions where key = ?").run(key);
    return result.changes > 0;
  }

  clearStickySessions(): number {
    const result = this.db.query("delete from sticky_sessions").run();
    return result.changes;
  }

  purgeStickySessions(input: StickySessionPurgeInput = {}): number {
    const cutoff = new Date(
      Date.now() - Math.max(0, input.maxAgeSeconds ?? 7 * 24 * 60 * 60) * 1000,
    ).toISOString();
    const scopeConditions: string[] = [];
    const scopeParams: Array<string> = [];

    if (input.provider) {
      scopeConditions.push("provider = ?");
      scopeParams.push(input.provider);
    }
    if (input.kind) {
      scopeConditions.push("kind = ?");
      scopeParams.push(input.kind);
    }
    if (input.accountId) {
      scopeConditions.push("account_id = ?");
      scopeParams.push(input.accountId);
    }
    const scopeWhere = scopeConditions.length > 0 ? ` where ${scopeConditions.join(" and ")}` : "";

    // The staleness comparison is TEXT ordering, which is only meaningful for
    // canonical ISO-8601 values: a corrupt updated_at such as "garbage" sorts
    // above every timestamp and would stay pinned forever. Corrupt rows are
    // found in code (not SQL) and excluded from the delete, so the valid
    // expired rows purge first and the corrupt rows are then surfaced loudly.
    // The scan and the delete share one write transaction so no row can turn
    // corrupt or expire between them.
    this.db.exec("begin immediate");
    let purged: number;
    let corrupt: StickySessionCorruptRow[];
    try {
      corrupt = (
        this.db
          .query(`select key, updated_at from sticky_sessions${scopeWhere}`)
          .all(...scopeParams) as Array<{ key: string; updated_at: string }>
      )
        .filter((row) => !isCanonicalIsoTimestamp(row.updated_at))
        .map((row) => ({ key: row.key, updatedAt: row.updated_at }));

      const conditions = ["updated_at <= ?", ...scopeConditions];
      const params = [cutoff, ...scopeParams];
      if (corrupt.length > 0) {
        conditions.push(`key not in (${corrupt.map(() => "?").join(", ")})`);
        params.push(...corrupt.map((row) => row.key));
      }
      purged = this.db
        .query(`delete from sticky_sessions where ${conditions.join(" and ")}`)
        .run(...params).changes;
      this.db.exec("commit");
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }

    if (corrupt.length > 0) throw new StickySessionCorruptError(corrupt, purged);
    return purged;
  }
}

const CORRUPT_VALUE_MAX_LENGTH = 64;

interface StickySessionCorruptRow {
  key: string;
  updatedAt: string;
}

/**
 * A sticky_sessions row holds an updated_at that is not a canonical ISO-8601
 * timestamp (the `Date.toISOString()` form the store writes), so the purge's
 * TEXT comparison cannot tell whether it is stale: a value like "garbage"
 * sorts above every timestamp and the session would stay pinned forever.
 * The purge deletes the valid expired rows first, leaves the corrupt rows in
 * place, then throws this naming the first corrupt key; `purged` reports how
 * many valid rows were deleted before the throw.
 */
export class StickySessionCorruptError extends Error {
  readonly component = "sticky-sessions";
  readonly key: string;
  readonly updatedAt: string;
  readonly corruptCount: number;
  readonly purged: number;

  constructor(corrupt: readonly StickySessionCorruptRow[], purged: number) {
    const [first] = corrupt;
    if (!first) throw new Error("StickySessionCorruptError requires at least one corrupt row");
    const shown = truncateCorruptValue(first.updatedAt);
    super(
      `sticky-sessions: corrupt updated_at ${JSON.stringify(shown)} on sticky session ${JSON.stringify(first.key)}` +
        `${corrupt.length > 1 ? ` (and ${corrupt.length - 1} more corrupt row(s))` : ""}; ` +
        `${purged} valid expired row(s) were purged before this failure. ` +
        `Remediation: delete or repair the named row (e.g. POST the key to /admin/sticky-sessions/delete, or set updated_at to an ISO-8601 timestamp).`,
    );
    this.name = "StickySessionCorruptError";
    this.key = first.key;
    this.updatedAt = shown;
    this.corruptCount = corrupt.length;
    this.purged = purged;
  }
}

function truncateCorruptValue(value: string): string {
  return value.length > CORRUPT_VALUE_MAX_LENGTH
    ? `${value.slice(0, CORRUPT_VALUE_MAX_LENGTH)}...`
    : value;
}

function isCanonicalIsoTimestamp(value: string): boolean {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

interface StickySessionRow {
  key: string;
  provider: ProviderId;
  kind: StickySessionKind;
  session_key: string;
  account_id: string;
  created_at: string;
  updated_at: string;
}

function rowToStickySession(row: StickySessionRow): StickySessionRecord {
  return {
    key: row.key,
    provider: row.provider,
    kind: row.kind,
    sessionKey: row.session_key,
    accountId: row.account_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
