import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AccountKind } from "./accounts";
import { defaultDatabasePath } from "./accounts";
import type { ProviderId } from "./index";
import { Database } from "./sqlite";
import { errorMessage } from "opencode-multi-account-core";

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
  /**
   * Deletes the valid expired sticky sessions in scope and returns how many
   * were deleted. If any in-scope row has a non-canonical `updated_at` (not an
   * ISO-8601 `Date.toISOString()` value), those rows are left in place and,
   * after the valid expired rows are purged, a StickySessionCorruptError is
   * thrown naming the first corrupt key. Both stores behave this way.
   */
  purgeStickySessions(input?: StickySessionPurgeInput): number;
}

export interface StickySessionStore extends StickySessionRegistry {
  getStickySession(key: string): StickySessionRecord | undefined;
  upsertStickySession(input: StickySessionUpsertInput): StickySessionRecord;
}

/**
 * Scope of a purge: rows whose `updated_at` is at or before `now -
 * maxAgeSeconds` (default 7 days; negative values clamp to 0) and that match
 * every filter given. Only in-scope rows are inspected, so a corrupt
 * `updated_at` outside the filters does not fail the purge (see
 * StickySessionRegistry.purgeStickySessions).
 */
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
    const candidates = [...this.sessions.values()]
      .filter((session) => isInPurgeScope(session, input))
      .map((session) => ({ key: session.key, updatedAt: session.updatedAt }));
    const { expiredKeys, corrupt } = partitionPurgeCandidates(candidates, purgeCutoffMs(input));

    let deleted = 0;
    for (const key of expiredKeys) {
      if (this.sessions.delete(key)) deleted += 1;
    }

    // An unparseable updatedAt cannot be judged stale; surface it typed, the
    // same as the SQLite store, after the valid expired rows are purged.
    if (corrupt.length > 0) throw new StickySessionCorruptError(corrupt, deleted);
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
    const conditions: string[] = [];
    const params: Array<string> = [];

    if (input.provider) {
      conditions.push("provider = ?");
      params.push(input.provider);
    }
    if (input.kind) {
      conditions.push("kind = ?");
      params.push(input.kind);
    }
    if (input.accountId) {
      conditions.push("account_id = ?");
      params.push(input.accountId);
    }
    const where = conditions.length > 0 ? ` where ${conditions.join(" and ")}` : "";
    const cutoffMs = purgeCutoffMs(input);

    // The staleness check must not be a SQL TEXT comparison: that only works
    // for canonical ISO-8601 values, and a corrupt updated_at such as
    // "garbage" sorts above every timestamp and would stay pinned forever.
    // The rows in scope are classified in code instead: valid expired rows are
    // deleted by key (in bounded chunks, so mass corruption cannot hit
    // SQLite's bound-variable limit), corrupt rows stay in place and are then
    // surfaced loudly. The scan and the deletes share one write transaction so
    // no row can turn corrupt or expire between them.
    this.db.exec("begin immediate");
    let purged = 0;
    let corrupt: StickySessionCorruptRow[];
    try {
      const rows = this.db
        .query(`select key, updated_at from sticky_sessions${where}`)
        .all(...params) as Array<{ key: string; updated_at: string }>;
      const partition = partitionPurgeCandidates(
        rows.map((row) => ({ key: row.key, updatedAt: row.updated_at })),
        cutoffMs,
      );
      corrupt = partition.corrupt;
      for (let offset = 0; offset < partition.expiredKeys.length; offset += DELETE_CHUNK_SIZE) {
        const chunk = partition.expiredKeys.slice(offset, offset + DELETE_CHUNK_SIZE);
        purged += this.db
          .query(`delete from sticky_sessions where key in (${chunk.map(() => "?").join(", ")})`)
          .run(...chunk).changes;
      }
      this.db.exec("commit");
    } catch (error) {
      this.rollbackAfterFailure();
      throw error;
    }

    if (corrupt.length > 0) throw new StickySessionCorruptError(corrupt, purged);
    return purged;
  }

  /**
   * Ends a failed transaction without ever masking the failure that caused
   * it: a rollback that itself fails (SQLite may already have ended the
   * transaction, e.g. RAISE(ROLLBACK) or an I/O error) is logged on the error
   * channel and the caller rethrows the original error.
   */
  private rollbackAfterFailure(): void {
    try {
      this.db.exec("rollback");
    } catch (rollbackError) {
      console.error(
        `sticky-sessions: rollback after a failed purge also failed: ${
          errorMessage(rollbackError)
        }`,
      );
    }
  }
}

/** Longest sticky key / corrupt value text an error message or field carries. */
export const STICKY_SESSION_ERROR_VALUE_MAX_LENGTH = 64;

/** Hex characters of the sha256 of the full key that the error carries for matching. */
export const STICKY_SESSION_KEY_FINGERPRINT_HEX_CHARS = 16;

/** Keys deleted per statement; far below SQLite's bound-variable limit. */
const DELETE_CHUNK_SIZE = 500;

interface StickySessionCorruptRow {
  key: string;
  updatedAt: string;
}

/**
 * A sticky session holds an updated_at that is not a canonical ISO-8601
 * timestamp (the `Date.toISOString()` form the stores write), so its age
 * cannot be judged: under the old TEXT comparison a value like "garbage"
 * sorted above every timestamp and the session stayed pinned forever.
 * The purge deletes the valid expired rows first, leaves the corrupt rows in
 * place, then throws this naming the first corrupt key (lowest by plain
 * string order); `purged` reports how many valid rows were deleted before the
 * throw. `key` and `updatedAt` are truncated to
 * STICKY_SESSION_ERROR_VALUE_MAX_LENGTH (keys embed client-supplied session
 * ids, and rows persisted before the auth-fingerprint change embed the last
 * 12 characters of the bearer Authorization header), so a truncated key is a
 * prefix to match against listStickySessions(). Surfaces that must not carry
 * the key text use `firstKeyFingerprint` instead: the sha256 of the FULL,
 * untruncated key, first STICKY_SESSION_KEY_FINGERPRINT_HEX_CHARS hex
 * characters - match it by hashing the keys listed by listStickySessions()
 * the same way.
 */
export class StickySessionCorruptError extends Error {
  readonly component = "sticky-sessions";
  readonly key: string;
  readonly updatedAt: string;
  readonly corruptCount: number;
  readonly purged: number;
  readonly firstKeyFingerprint: string;

  constructor(corrupt: readonly StickySessionCorruptRow[], purged: number) {
    const [first] = corrupt;
    if (!first) throw new Error("StickySessionCorruptError requires at least one corrupt row");
    const key = truncateForError(first.key);
    const updatedAt = truncateForError(first.updatedAt);
    super(
      `sticky-sessions: corrupt updated_at ${JSON.stringify(updatedAt)} on sticky session ${JSON.stringify(key)}` +
        `${corrupt.length > 1 ? ` (and ${corrupt.length - 1} more corrupt row(s))` : ""}; ` +
        `${purged} valid expired row(s) were purged before this failure. ` +
        "Remediation: delete or repair the named row (deleteStickySession(key), or rewrite updated_at " +
        "as an ISO-8601 timestamp such as new Date().toISOString()).",
    );
    this.name = "StickySessionCorruptError";
    this.key = key;
    this.updatedAt = updatedAt;
    this.corruptCount = corrupt.length;
    this.purged = purged;
    this.firstKeyFingerprint = createHash("sha256")
      .update(first.key)
      .digest("hex")
      .slice(0, STICKY_SESSION_KEY_FINGERPRINT_HEX_CHARS);
  }
}

function truncateForError(value: string): string {
  return value.length > STICKY_SESSION_ERROR_VALUE_MAX_LENGTH
    ? `${value.slice(0, STICKY_SESSION_ERROR_VALUE_MAX_LENGTH)}...`
    : value;
}

function purgeCutoffMs(input: StickySessionPurgeInput): number {
  return Date.now() - Math.max(0, input.maxAgeSeconds ?? 7 * 24 * 60 * 60) * 1000;
}

function isInPurgeScope(session: StickySessionRecord, input: StickySessionPurgeInput): boolean {
  if (input.provider && session.provider !== input.provider) return false;
  if (input.kind && session.kind !== input.kind) return false;
  if (input.accountId && session.accountId !== input.accountId) return false;
  return true;
}

/**
 * Splits purge candidates into the keys of valid rows at or before the cutoff
 * and the corrupt rows (non-canonical updated_at), the latter sorted by key
 * so the error names a deterministic first row.
 */
function partitionPurgeCandidates(
  candidates: readonly StickySessionCorruptRow[],
  cutoffMs: number,
): { expiredKeys: string[]; corrupt: StickySessionCorruptRow[] } {
  const expiredKeys: string[] = [];
  const corrupt: StickySessionCorruptRow[] = [];
  for (const candidate of candidates) {
    if (!isCanonicalIsoTimestamp(candidate.updatedAt)) {
      corrupt.push(candidate);
    } else if (Date.parse(candidate.updatedAt) <= cutoffMs) {
      expiredKeys.push(candidate.key);
    }
  }
  corrupt.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { expiredKeys, corrupt };
}

/**
 * The canonical updated_at form is exactly `Date.toISOString()`: parseable
 * AND round-trip equal. This one predicate defines "corrupt updated_at"
 * everywhere - the purge corruption check and the gateway list marker both
 * consume it, so a row the purge refuses to age is exactly a row the admin
 * list marks corrupt.
 */
export function isCanonicalIsoTimestamp(value: string): boolean {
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
