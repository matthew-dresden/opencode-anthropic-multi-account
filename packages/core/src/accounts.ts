import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {
  assertKeyShapes,
  assertWritableKeyShapes,
  reconcileSecrets,
  releaseSecrets,
  releaseSecretsExcept,
  scrubIfString,
} from "opencode-multi-account-core";
import {
  readUsageRateLimitBoundary,
  shouldRecoverRateLimitStateAfterUsage,
} from "./account-state";
import type { ProviderId } from "./index";
import type { AccountFailureClass, AccountFailurePhase } from "./provider-executor";
import { Database } from "./sqlite";
import { errorMessage } from "opencode-multi-account-core";

export type AccountKind = "oauth";

export const CLAUDE_CODE_CACHED_USAGE_FORMAT = "percent-v1";

declare const rateLimitRevisionBrand: unique symbol;
export type RateLimitRevision = number & { readonly [rateLimitRevisionBrand]: true };

export interface AccountRecord {
  id: string;
  provider: ProviderId;
  kind: AccountKind;
  name: string;
  enabled: boolean;
  credentials: Record<string, unknown>;
  metadata: Record<string, unknown>;
  failureCount: number;
  lastUsedAt?: string;
  lastErrorAt?: string;
  rateLimitResetAt?: string;
  rateLimitBlockedAt?: string;
  rateLimitCooldownUntil?: string;
  rateLimitObservedAt?: number;
  authCooldownUntil?: string;
  consecutiveAuthFailures: number;
  lastFailureClass?: AccountFailureClass;
  lastFailureCode?: string;
  lastFailureMessage?: string;
  lastFailurePhase?: AccountFailurePhase;
  reauthRequiredReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AccountCreateInput {
  provider: ProviderId;
  kind: AccountKind;
  name?: string;
  enabled?: boolean;
  credentials?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface AccountUpdateInput {
  name?: string;
  enabled?: boolean;
  credentials?: Record<string, unknown>;
  credentialsPatch?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  metadataPatch?: Record<string, unknown>;
  metadataMergePatch?: Record<string, unknown>;
  expectedCredentials?: Record<string, unknown>;
  refreshedCredentials?: Record<string, unknown>;
  usageSnapshotGuard?: {
    observedAt: number;
    cachedUsageAt?: number;
    rateLimitBlockedAt?: string;
    expectedRateLimitRevision: RateLimitRevision | null;
  };
  recoverRateLimitState?: boolean;
}

export function createAccountRefreshUpdate(
  account: Pick<
    AccountRecord,
    "credentials" | "metadata" | "rateLimitBlockedAt" | "rateLimitObservedAt"
  >,
  refreshed: {
    credentials?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  },
  options: {
    usageObservedAt?: number;
    recoverRateLimitState?: boolean;
  } = {},
): AccountUpdateInput {
  return {
    expectedCredentials: toPersistedRecordShape(account.credentials),
    ...(refreshed.credentials
      ? {
        refreshedCredentials: toPersistedRecordShape({
          ...account.credentials,
          ...refreshed.credentials,
        }),
      }
      : {}),
    ...(refreshed.credentials
      ? { credentialsPatch: changedRecordFields(account.credentials, refreshed.credentials) }
      : {}),
    ...(refreshed.metadata
      ? { metadataMergePatch: changedMetadataFields(account.metadata, refreshed.metadata) }
      : {}),
    ...(options.usageObservedAt !== undefined
      ? {
        usageSnapshotGuard: {
          observedAt: options.usageObservedAt,
          cachedUsageAt: readMetadataUsageTimestamp(account.metadata),
          rateLimitBlockedAt: account.rateLimitBlockedAt,
          expectedRateLimitRevision: captureRateLimitRevision(account),
        },
      }
      : {}),
    ...(options.recoverRateLimitState ? { recoverRateLimitState: true } : {}),
  };
}

export interface AccountResetStateInput {
  enable?: boolean;
}

export interface AccountSuccessInput {
  kind?: "request" | "transport";
  expectedRateLimitRevision?: RateLimitRevision | null;
}

export function captureRateLimitRevision(
  account: Pick<AccountRecord, "rateLimitObservedAt">,
): RateLimitRevision | null {
  return account.rateLimitObservedAt === undefined
    ? null
    : account.rateLimitObservedAt as RateLimitRevision;
}

export interface AccountStore {
  list(): Promise<AccountRecord[]>;
  get(id: string): Promise<AccountRecord | undefined>;
  listByProvider(provider: ProviderId): Promise<AccountRecord[]>;
  create(input: AccountCreateInput): Promise<AccountRecord>;
  update(id: string, input: AccountUpdateInput): Promise<AccountRecord | undefined>;
  resetState(id: string, input?: AccountResetStateInput): Promise<AccountRecord | undefined>;
  recordSuccess(id: string, input?: AccountSuccessInput): Promise<AccountRecord | undefined>;
  recordFailure(id: string, input: AccountFailureInput): Promise<AccountRecord | undefined>;
  delete(id: string): Promise<boolean>;
}

export interface AccountFailureInput {
  status: number;
  message?: string;
  metadata?: Record<string, unknown>;
  rateLimitResetAt?: string;
  rateLimitCooldownUntil?: string;
  failureClass?: AccountFailureClass;
  failureCode?: string;
  failurePhase?: AccountFailurePhase;
  reauthRequiredReason?: string;
}

export interface PublicAccountRecord {
  id: string;
  provider: ProviderId;
  kind: AccountKind;
  name: string;
  enabled: boolean;
  credentialKeys: string[];
  metadata: Record<string, unknown>;
  failureCount: number;
  lastUsedAt?: string;
  lastErrorAt?: string;
  rateLimitResetAt?: string;
  rateLimitBlockedAt?: string;
  rateLimitCooldownUntil?: string;
  authCooldownUntil?: string;
  consecutiveAuthFailures: number;
  lastFailureClass?: AccountFailureClass;
  lastFailureCode?: string;
  lastFailureMessage?: string;
  lastFailurePhase?: AccountFailurePhase;
  reauthRequiredReason?: string;
  createdAt: string;
  updatedAt: string;
}

const CREDENTIAL_TOKEN_FIELDS = ["accessToken", "refreshToken"] as const;

/**
 * Keeps the secret registry in step with the accounts of one store: an account is
 * an owner holding its current access and refresh tokens, so a rotation
 * releases the old token and a deletion releases the account's tokens (the
 * registry follows the credentials the store holds). Rows another process
 * changed are reconciled on the next read through this store. A
 * MemoryAccountStore has no dispose: a discarded instance keeps its holdings
 * until the process exits.
 */
class CredentialRegistration {
  constructor(private readonly prefix: string) {}

  private owner(id: string): string {
    return `${this.prefix}${id}`;
  }

  sync(account: AccountRecord): void {
    reconcileSecrets(this.owner(account.id), CREDENTIAL_TOKEN_FIELDS.map((field) => account.credentials[field]));
  }

  /** `complete`: `accounts` is the full table read, so owners of rows that are gone are released. */
  syncAll(accounts: readonly AccountRecord[], complete: boolean): void {
    for (const account of accounts) this.sync(account);
    if (complete) releaseSecretsExcept(this.prefix, new Set(accounts.map((account) => this.owner(account.id))));
  }

  forget(id: string): void {
    releaseSecrets(this.owner(id));
  }
}

let memoryStoreCount = 0;

export class MemoryAccountStore implements AccountStore {
  private readonly accounts = new Map<string, AccountRecord>();
  private readonly registration = new CredentialRegistration(`memory-accounts:${(memoryStoreCount += 1)}:`);

  async list(): Promise<AccountRecord[]> {
    return [...this.accounts.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<AccountRecord | undefined> {
    return this.accounts.get(id);
  }

  async listByProvider(provider: ProviderId): Promise<AccountRecord[]> {
    return (await this.list()).filter((account) => account.provider === provider);
  }

  async create(input: AccountCreateInput): Promise<AccountRecord> {
    const account = createAccountRecord(input);
    this.accounts.set(account.id, account);
    this.registration.sync(account);
    return account;
  }

  async update(id: string, input: AccountUpdateInput): Promise<AccountRecord | undefined> {
    const existing = this.accounts.get(id);
    if (!existing) return undefined;
    if (!matchesCredentialPrecondition(existing.credentials, input)) return undefined;

    const updated = updateAccountRecord(existing, input);
    this.accounts.set(id, updated);
    this.registration.sync(updated);
    return updated;
  }

  async resetState(
    id: string,
    input: AccountResetStateInput = {},
  ): Promise<AccountRecord | undefined> {
    const existing = this.accounts.get(id);
    if (!existing) return undefined;

    const updated = resetAccountState(existing, input);
    this.accounts.set(id, updated);
    return updated;
  }

  async recordSuccess(
    id: string,
    input: AccountSuccessInput = {},
  ): Promise<AccountRecord | undefined> {
    const existing = this.accounts.get(id);
    if (!existing) return undefined;

    const updated = recordAccountSuccess(existing, input);
    this.accounts.set(id, updated);
    return updated;
  }

  async recordFailure(
    id: string,
    input: AccountFailureInput,
  ): Promise<AccountRecord | undefined> {
    const existing = this.accounts.get(id);
    if (!existing) return undefined;

    const updated = recordAccountFailure(existing, input);
    this.accounts.set(id, updated);
    return updated;
  }

  async delete(id: string): Promise<boolean> {
    this.registration.forget(id);
    return this.accounts.delete(id);
  }
}

export class SQLiteAccountStore implements AccountStore {
  private readonly db: Database;
  private readonly registration: CredentialRegistration;

  constructor(path = defaultDatabasePath()) {
    mkdirSync(dirname(path), { recursive: true });
    this.registration = new CredentialRegistration(`sqlite-accounts:${path}:`);
    this.db = new Database(path);
    this.db.exec(`
      create table if not exists accounts (
        id text primary key,
        provider text not null,
        kind text not null,
        name text not null,
        enabled integer not null,
        credentials_json text not null,
        metadata_json text not null,
        failure_count integer not null default 0,
          last_used_at text,
          last_error_at text,
          rate_limit_reset_at text,
          rate_limit_blocked_at text,
          rate_limit_cooldown_until text,
          rate_limit_observed_at integer,
          auth_cooldown_until text,
        consecutive_auth_failures integer not null default 0,
        last_failure_class text,
        last_failure_code text,
        last_failure_message text,
        last_failure_phase text,
        reauth_required_reason text,
        created_at text not null,
        updated_at text not null
      );
    `);
    addColumnIfMissing(this.db, "failure_count", "integer not null default 0");
    addColumnIfMissing(this.db, "last_used_at", "text");
      addColumnIfMissing(this.db, "last_error_at", "text");
      addColumnIfMissing(this.db, "rate_limit_reset_at", "text");
      addColumnIfMissing(this.db, "rate_limit_blocked_at", "text");
      addColumnIfMissing(this.db, "rate_limit_cooldown_until", "text");
      addColumnIfMissing(this.db, "rate_limit_observed_at", "integer");
      addColumnIfMissing(this.db, "auth_cooldown_until", "text");
    addColumnIfMissing(this.db, "consecutive_auth_failures", "integer not null default 0");
    addColumnIfMissing(this.db, "last_failure_class", "text");
    addColumnIfMissing(this.db, "last_failure_code", "text");
    addColumnIfMissing(this.db, "last_failure_message", "text");
    addColumnIfMissing(this.db, "last_failure_phase", "text");
    addColumnIfMissing(this.db, "reauth_required_reason", "text");
  }

  async list(): Promise<AccountRecord[]> {
    const rows = this.db
      .query("select * from accounts order by created_at asc")
      .all() as AccountRow[];
    return rowsToAccounts(rows, "accounts table", this.registration, true);
  }

  async get(id: string): Promise<AccountRecord | undefined> {
    return this.read(id);
  }

  private read(id: string): AccountRecord | undefined {
    const row = this.db
      .query("select * from accounts where id = ?")
      .get(id) as AccountRow | null;
    return row ? rowsToAccounts([row], `accounts table row ${row.id}`, this.registration, false)[0] : undefined;
  }

  async listByProvider(provider: ProviderId): Promise<AccountRecord[]> {
    const rows = this.db
      .query("select * from accounts where provider = ? order by created_at asc")
      .all(provider) as AccountRow[];
    return rowsToAccounts(rows, `accounts table (provider ${provider})`, this.registration, false);
  }

  async create(input: AccountCreateInput): Promise<AccountRecord> {
    const account = createAccountRecord(input);
    this.db
      .query(
        `insert into accounts (
          id, provider, kind, name, enabled,
          credentials_json, metadata_json, failure_count,
            last_used_at, last_error_at, rate_limit_reset_at,
            rate_limit_blocked_at, rate_limit_cooldown_until,
            rate_limit_observed_at,
            auth_cooldown_until, consecutive_auth_failures,
            last_failure_class, last_failure_code, last_failure_message, last_failure_phase,
            reauth_required_reason, created_at, updated_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        account.id,
        account.provider,
        account.kind,
        account.name,
        account.enabled ? 1 : 0,
        JSON.stringify(account.credentials),
        JSON.stringify(account.metadata),
        account.failureCount,
          account.lastUsedAt ?? null,
          account.lastErrorAt ?? null,
          account.rateLimitResetAt ?? null,
          account.rateLimitBlockedAt ?? null,
          account.rateLimitCooldownUntil ?? null,
          account.rateLimitObservedAt ?? null,
          account.authCooldownUntil ?? null,
        account.consecutiveAuthFailures,
        account.lastFailureClass ?? null,
        account.lastFailureCode ?? null,
        account.lastFailureMessage ?? null,
        account.lastFailurePhase ?? null,
        account.reauthRequiredReason ?? null,
        account.createdAt,
        account.updatedAt,
      );
    this.registration.sync(account);
    return account;
  }

  async update(id: string, input: AccountUpdateInput): Promise<AccountRecord | undefined> {
    this.db.exec("begin immediate");
    try {
      const existing = this.read(id);
      if (!existing || !matchesCredentialPrecondition(existing.credentials, input)) {
        this.db.exec("commit");
        return undefined;
      }

      const updated = updateAccountRecord(existing, input);
      const result = this.db
        .query(
          `update accounts
            set name = ?,
                enabled = ?,
                credentials_json = ?,
                metadata_json = ?,
                updated_at = ?
            where id = ?`,
        )
        .run(
          updated.name,
          updated.enabled ? 1 : 0,
          JSON.stringify(updated.credentials),
          JSON.stringify(updated.metadata),
          updated.updatedAt,
          id,
        );
      if (result.changes > 0) this.persistAccountState(updated);
      this.db.exec("commit");
      if (result.changes > 0) this.registration.sync(updated);
      return result.changes > 0 ? updated : undefined;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async resetState(
    id: string,
    input: AccountResetStateInput = {},
  ): Promise<AccountRecord | undefined> {
    return this.mutateAccountState(id, (existing) => resetAccountState(existing, input));
  }

  async recordSuccess(
    id: string,
    input: AccountSuccessInput = {},
  ): Promise<AccountRecord | undefined> {
    return this.mutateAccountState(id, (existing) => recordAccountSuccess(existing, input));
  }

  async recordFailure(
    id: string,
    input: AccountFailureInput,
  ): Promise<AccountRecord | undefined> {
    return this.mutateAccountState(id, (existing) => recordAccountFailure(existing, input));
  }

  async delete(id: string): Promise<boolean> {
    const result = this.db.query("delete from accounts where id = ?").run(id);
    if (result.changes > 0) this.registration.forget(id);
    return result.changes > 0;
  }

  private mutateAccountState(
    id: string,
    mutate: (existing: AccountRecord) => AccountRecord,
  ): AccountRecord | undefined {
    this.db.exec("begin immediate");
    try {
      const existing = this.read(id);
      if (!existing) {
        this.db.exec("commit");
        return undefined;
      }
      const updated = mutate(existing);
      this.persistAccountState(updated);
      this.db.exec("commit");
      return updated;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  private persistAccountState(account: AccountRecord): void {
    this.db
      .query(
        `update accounts
          set enabled = ?,
              metadata_json = ?,
              failure_count = ?,
                last_used_at = ?,
                last_error_at = ?,
                rate_limit_reset_at = ?,
                rate_limit_blocked_at = ?,
                rate_limit_cooldown_until = ?,
                rate_limit_observed_at = ?,
                auth_cooldown_until = ?,
              consecutive_auth_failures = ?,
              last_failure_class = ?,
              last_failure_code = ?,
              last_failure_message = ?,
              last_failure_phase = ?,
              reauth_required_reason = ?,
              updated_at = ?
          where id = ?`,
      )
      .run(
        account.enabled ? 1 : 0,
        JSON.stringify(account.metadata),
        account.failureCount,
          account.lastUsedAt ?? null,
          account.lastErrorAt ?? null,
          account.rateLimitResetAt ?? null,
          account.rateLimitBlockedAt ?? null,
          account.rateLimitCooldownUntil ?? null,
          account.rateLimitObservedAt ?? null,
          account.authCooldownUntil ?? null,
        account.consecutiveAuthFailures,
        account.lastFailureClass ?? null,
        account.lastFailureCode ?? null,
        account.lastFailureMessage ?? null,
        account.lastFailurePhase ?? null,
        account.reauthRequiredReason ?? null,
        account.updatedAt,
        account.id,
      );
  }
}

export function toPublicAccount(account: AccountRecord): PublicAccountRecord {
  return {
    id: account.id,
    provider: account.provider,
    kind: account.kind,
    name: account.name,
    enabled: account.enabled,
    credentialKeys: Object.keys(account.credentials),
    metadata: account.metadata,
    failureCount: account.failureCount,
      lastUsedAt: account.lastUsedAt,
      lastErrorAt: account.lastErrorAt,
      rateLimitResetAt: account.rateLimitResetAt,
      rateLimitBlockedAt: account.rateLimitBlockedAt,
      rateLimitCooldownUntil: account.rateLimitCooldownUntil,
      authCooldownUntil: account.authCooldownUntil,
    consecutiveAuthFailures: account.consecutiveAuthFailures,
    lastFailureClass: account.lastFailureClass,
    lastFailureCode: account.lastFailureCode,
    lastFailureMessage: account.lastFailureMessage,
    lastFailurePhase: account.lastFailurePhase,
    reauthRequiredReason: account.reauthRequiredReason,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}

export function defaultDatabasePath(): string {
  if (process.env.KYOLI_DATABASE_PATH) return process.env.KYOLI_DATABASE_PATH;
  const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(dataHome, "kyoli-gam", "kyoli.db");
}

interface AccountRow {
  id: string;
  provider: ProviderId;
  kind: AccountKind;
  name: string;
  enabled: number;
  credentials_json: string;
  metadata_json: string;
  failure_count?: number;
  last_used_at?: string | null;
    last_error_at?: string | null;
    rate_limit_reset_at?: string | null;
    rate_limit_blocked_at?: string | null;
    rate_limit_cooldown_until?: string | null;
    rate_limit_observed_at?: number | null;
    auth_cooldown_until?: string | null;
  consecutive_auth_failures?: number;
  last_failure_class?: string | null;
  last_failure_code?: string | null;
  last_failure_message?: string | null;
  last_failure_phase?: string | null;
  reauth_required_reason?: string | null;
  created_at: string;
  updated_at: string;
}

// A malformed token is refused when it is WRITTEN too (create and update, both
// stores; the accessToken and refreshToken fields are the ones checked), so a write through
// these stores does not produce a row that the SQLite load-time refusal
// of the set would then reject.
function assertWritableCredentials(credentials: Record<string, unknown>): void {
  assertWritableKeyShapes(
    "account credentials being stored",
    CREDENTIAL_TOKEN_FIELDS.map((field) => ({ index: 0, field, value: credentials[field] })),
  );
}

function createAccountRecord(input: AccountCreateInput): AccountRecord {
  assertWritableCredentials(input.credentials ?? {});
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  return {
    id,
    provider: input.provider,
    kind: input.kind,
    name: input.name ?? `${input.provider} ${input.kind}`,
    enabled: input.enabled ?? true,
    credentials: input.credentials ?? {},
    metadata: normalizeAccountMetadata(input.provider, input.metadata ?? {}),
    failureCount: 0,
    consecutiveAuthFailures: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function updateAccountRecord(
  existing: AccountRecord,
  input: AccountUpdateInput,
): AccountRecord {
  const nowMs = Date.now();
  const previousUsageBoundary = readUsageRateLimitBoundary(existing.metadata, nowMs);
  const baseCredentials = input.credentials ?? existing.credentials;
  const credentials = input.credentialsPatch
    ? { ...baseCredentials, ...input.credentialsPatch }
    : baseCredentials;
  assertWritableCredentials(credentials);
  const credentialUpdateKind = classifyCredentialUpdate(existing.credentials, credentials, input);
  const metadata = input.metadata ?? existing.metadata;
  const metadataPatched = input.metadataPatch
    ? { ...metadata, ...input.metadataPatch }
    : metadata;
  const hasConcurrentUsage = hasConcurrentUsageObservation(existing, input);
  const metadataMergePatch = input.metadataMergePatch && hasConcurrentUsage
    ? withoutUsageSnapshot(input.metadataMergePatch)
    : input.metadataMergePatch;
  const updated: AccountRecord = {
    ...existing,
    name: input.name ?? existing.name,
    enabled: input.enabled ?? existing.enabled,
    credentials,
    metadata: normalizeAccountMetadata(
      existing.provider,
      metadataMergePatch
        ? applyRecordMergePatch(metadataPatched, metadataMergePatch)
        : metadataPatched,
    ),
    failureCount: existing.failureCount,
      lastUsedAt: existing.lastUsedAt,
      lastErrorAt: existing.lastErrorAt,
      rateLimitResetAt: existing.rateLimitResetAt,
      rateLimitBlockedAt: existing.rateLimitBlockedAt,
      rateLimitCooldownUntil: existing.rateLimitCooldownUntil,
      rateLimitObservedAt: existing.rateLimitObservedAt,
      authCooldownUntil: existing.authCooldownUntil,
    consecutiveAuthFailures: existing.consecutiveAuthFailures,
    lastFailureClass: existing.lastFailureClass,
    lastFailureCode: existing.lastFailureCode,
    lastFailureMessage: existing.lastFailureMessage,
    lastFailurePhase: existing.lastFailurePhase,
    reauthRequiredReason: existing.reauthRequiredReason,
    updatedAt: new Date(nowMs).toISOString(),
  };
  if (credentialUpdateKind === "replacement") {
    return recoverAccountRateLimitState(updated, { clearUsage: true, nowMs });
  }
  if (!input.usageSnapshotGuard || hasConcurrentUsage) {
    if (credentialUpdateKind === "managed-refresh") {
      updated.rateLimitObservedAt = nextRateLimitRevision(updated.rateLimitObservedAt, nowMs);
    }
    return updated;
  }
  if (input.recoverRateLimitState && shouldRecoverRateLimitStateAfterUsage(updated, nowMs)) {
    return recoverAccountRateLimitState(updated, { nowMs });
  }
  if (credentialUpdateKind === "managed-refresh"
    || previousUsageBoundary !== readUsageRateLimitBoundary(updated.metadata, nowMs)) {
    updated.rateLimitObservedAt = nextRateLimitRevision(updated.rateLimitObservedAt, nowMs);
  }
  return updated;
}

function hasConcurrentUsageObservation(
  current: AccountRecord,
  input: AccountUpdateInput,
): boolean {
  const guard = input.usageSnapshotGuard;
  if (!guard) return false;

  if (captureRateLimitRevision(current) !== guard.expectedRateLimitRevision) return true;
  if (current.rateLimitBlockedAt !== guard.rateLimitBlockedAt) return true;

  const currentUsageAt = readMetadataUsageTimestamp(current.metadata);
  if (currentUsageAt !== guard.cachedUsageAt && currentUsageAt !== undefined && currentUsageAt >= guard.observedAt) {
    return true;
  }

  return false;
}

function withoutUsageSnapshot(metadata: Record<string, unknown>): Record<string, unknown> {
  const preserved = { ...metadata };
  delete preserved.cachedUsage;
  delete preserved.cachedUsageAt;
  delete preserved.usage;
  delete preserved.usageCachedAt;
  return preserved;
}

function hasCredentialGenerationChanged(
  existing: Record<string, unknown>,
  replacement: Record<string, unknown>,
): boolean {
  return !isDeepStrictEqual(
    toPersistedRecordShape({
      accessToken: existing.accessToken,
      refreshToken: existing.refreshToken,
    }),
    toPersistedRecordShape({
      accessToken: replacement.accessToken,
      refreshToken: replacement.refreshToken,
    }),
  );
}

type CredentialUpdateKind = "unchanged" | "managed-refresh" | "replacement";

function classifyCredentialUpdate(
  existing: Record<string, unknown>,
  updated: Record<string, unknown>,
  input: AccountUpdateInput,
): CredentialUpdateKind {
  if (!hasCredentialGenerationChanged(existing, updated)) return "unchanged";

  const isManagedRefresh = input.credentials === undefined
    && input.credentialsPatch !== undefined
    && input.expectedCredentials !== undefined
    && input.refreshedCredentials !== undefined
    && isDeepStrictEqual(
      toPersistedRecordShape(updated),
      toPersistedRecordShape(input.refreshedCredentials),
    );
  return isManagedRefresh ? "managed-refresh" : "replacement";
}

function readMetadataUsageTimestamp(metadata: Record<string, unknown>): number | undefined {
  return readFiniteNumber(metadata.cachedUsageAt ?? metadata.usageCachedAt);
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function changedRecordFields(
  previous: Record<string, unknown>,
  refreshed: Record<string, unknown>,
  includeRemoved = false,
): Record<string, unknown> {
  const changed: Record<string, unknown> = {};
  if (includeRemoved) {
    for (const key of Object.keys(previous)) {
      if (!Object.prototype.hasOwnProperty.call(refreshed, key)) changed[key] = undefined;
    }
  }
  for (const [key, value] of Object.entries(refreshed)) {
    const previousValue = previous[key];
    if (isRecordValue(previousValue) && isRecordValue(value)) {
      const nested = changedRecordFields(previousValue, value, includeRemoved);
      if (Object.keys(nested).length > 0) changed[key] = nested;
    } else if (!isDeepStrictEqual(previousValue, value)) {
      changed[key] = value;
    }
  }
  return changed;
}

function changedMetadataFields(
  previous: Record<string, unknown>,
  refreshed: Record<string, unknown>,
): Record<string, unknown> {
  const changed = changedRecordFields(previous, refreshed);
  for (const key of ["cachedUsage", "usage"]) {
    const previousSnapshot = previous[key];
    const refreshedSnapshot = refreshed[key];
    if (!isRecordValue(previousSnapshot) || !isRecordValue(refreshedSnapshot)) continue;

    const snapshotChanges = changedRecordFields(previousSnapshot, refreshedSnapshot, true);
    if (Object.keys(snapshotChanges).length > 0) changed[key] = snapshotChanges;
  }
  return changed;
}

function applyRecordMergePatch(
  previous: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...previous };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete merged[key];
      continue;
    }
    if (isRecordValue(merged[key]) && isRecordValue(value)) {
      merged[key] = applyRecordMergePatch(merged[key] as Record<string, unknown>, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesCredentialPrecondition(
  current: Record<string, unknown>,
  input: AccountUpdateInput,
): boolean {
  if (!input.expectedCredentials) return true;
  const persistedCurrent = toPersistedRecordShape(current);
  return isDeepStrictEqual(persistedCurrent, toPersistedRecordShape(input.expectedCredentials))
    || (input.refreshedCredentials !== undefined
      && isDeepStrictEqual(
        persistedCurrent,
        toPersistedRecordShape(input.refreshedCredentials),
      ));
}

function toPersistedRecordShape(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function recordAccountSuccess(
  existing: AccountRecord,
  input: AccountSuccessInput,
): AccountRecord {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const clearsUsage = existing.rateLimitResetAt !== undefined
    || existing.rateLimitBlockedAt !== undefined
    || existing.rateLimitCooldownUntil !== undefined
    || readUsageRateLimitBoundary(existing.metadata, nowMs) !== "";
  const lostRateLimitRace = input.kind === "request"
    && input.expectedRateLimitRevision !== undefined
    && captureRateLimitRevision(existing) !== input.expectedRateLimitRevision;
  if (input.kind === "transport") {
    return {
      ...existing,
      lastUsedAt: now,
      updatedAt: now,
    };
  }
  if (lostRateLimitRace) {
    return {
      ...existing,
      ...(clearsUsage
        ? {}
        : {
          failureCount: 0,
          lastErrorAt: undefined,
          lastFailureClass: undefined,
          lastFailureCode: undefined,
          lastFailureMessage: undefined,
          lastFailurePhase: undefined,
        }),
      lastUsedAt: now,
      authCooldownUntil: undefined,
      consecutiveAuthFailures: 0,
      updatedAt: now,
    };
  }

  return {
    ...existing,
    failureCount: 0,
    lastUsedAt: now,
    lastErrorAt: undefined,
    metadata: clearsUsage ? withoutUsageSnapshot(existing.metadata) : existing.metadata,
    rateLimitResetAt: undefined,
    rateLimitBlockedAt: undefined,
    rateLimitCooldownUntil: undefined,
    rateLimitObservedAt: clearsUsage
      ? nextRateLimitRevision(existing.rateLimitObservedAt, nowMs)
      : existing.rateLimitObservedAt,
    authCooldownUntil: undefined,
    consecutiveAuthFailures: 0,
    lastFailureClass: undefined,
    lastFailureCode: undefined,
    lastFailureMessage: undefined,
    lastFailurePhase: undefined,
    updatedAt: now,
  };
}

function resetAccountState(
  existing: AccountRecord,
  input: AccountResetStateInput,
): AccountRecord {
  const nowMs = Date.now();
  return {
    ...existing,
    enabled: input.enable ? true : existing.enabled,
    failureCount: 0,
    lastErrorAt: undefined,
    metadata: withoutUsageSnapshot(existing.metadata),
    rateLimitResetAt: undefined,
    rateLimitBlockedAt: undefined,
    rateLimitCooldownUntil: undefined,
    rateLimitObservedAt: nextRateLimitRevision(existing.rateLimitObservedAt, nowMs),
    authCooldownUntil: undefined,
    consecutiveAuthFailures: 0,
    lastFailureClass: undefined,
    lastFailureCode: undefined,
    lastFailureMessage: undefined,
    lastFailurePhase: undefined,
    reauthRequiredReason: undefined,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function recoverAccountRateLimitState(
  existing: AccountRecord,
  options: { clearUsage?: boolean; nowMs?: number } = {},
): AccountRecord {
  const nowMs = options.nowMs ?? Date.now();
  const recoveringRateLimitFailure = existing.lastFailureClass === "rate_limit"
    || existing.lastFailureClass === "quota";
  return {
    ...existing,
    metadata: options.clearUsage ? withoutUsageSnapshot(existing.metadata) : existing.metadata,
    failureCount: recoveringRateLimitFailure ? 0 : existing.failureCount,
    lastErrorAt: recoveringRateLimitFailure ? undefined : existing.lastErrorAt,
    rateLimitResetAt: undefined,
    rateLimitBlockedAt: undefined,
    rateLimitCooldownUntil: undefined,
    rateLimitObservedAt: nextRateLimitRevision(existing.rateLimitObservedAt, nowMs),
    lastFailureClass: recoveringRateLimitFailure ? undefined : existing.lastFailureClass,
    lastFailureCode: recoveringRateLimitFailure ? undefined : existing.lastFailureCode,
    lastFailureMessage: recoveringRateLimitFailure ? undefined : existing.lastFailureMessage,
    lastFailurePhase: recoveringRateLimitFailure ? undefined : existing.lastFailurePhase,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function nextRateLimitRevision(
  previous: number | undefined,
  nowMs = Date.now(),
): RateLimitRevision {
  return Math.max(nowMs, (previous ?? 0) + 1) as RateLimitRevision;
}

function recordAccountFailure(
  existing: AccountRecord,
  input: AccountFailureInput,
): AccountRecord {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const authFailure = input.status === 401 || input.status === 403;
  const rateLimitFailure = input.status === 429;
  const consecutiveAuthFailures = authFailure
    ? existing.consecutiveAuthFailures + 1
    : existing.consecutiveAuthFailures;
  const reauthRequiredReason = input.reauthRequiredReason ?? existing.reauthRequiredReason;
  const preserveExistingReauthFailure = Boolean(existing.reauthRequiredReason && !input.reauthRequiredReason);

  return {
    ...existing,
    enabled: reauthRequiredReason ? false : existing.enabled,
    metadata: normalizeAccountMetadata(
      existing.provider,
      input.metadata ? { ...existing.metadata, ...input.metadata } : existing.metadata,
    ),
    failureCount: existing.failureCount + 1,
    lastErrorAt: now,
    rateLimitResetAt: rateLimitFailure ? input.rateLimitResetAt : existing.rateLimitResetAt,
    rateLimitBlockedAt: rateLimitFailure ? now : existing.rateLimitBlockedAt,
    rateLimitCooldownUntil: rateLimitFailure
      ? input.rateLimitCooldownUntil ?? input.rateLimitResetAt
      : existing.rateLimitCooldownUntil,
    rateLimitObservedAt: rateLimitFailure
      ? nextRateLimitRevision(existing.rateLimitObservedAt, nowMs)
      : existing.rateLimitObservedAt,
    lastFailureClass: preserveExistingReauthFailure
      ? existing.lastFailureClass ?? input.failureClass ?? failureClassFromStatus(input.status)
      : input.failureClass ?? failureClassFromStatus(input.status),
    lastFailureCode: preserveExistingReauthFailure
      ? existing.lastFailureCode ?? input.failureCode
      : input.failureCode,
    lastFailureMessage: preserveExistingReauthFailure
      ? existing.lastFailureMessage ?? scrubIfString(input.message)
      : scrubIfString(input.message),
    lastFailurePhase: preserveExistingReauthFailure
      ? existing.lastFailurePhase ?? input.failurePhase
      : input.failurePhase,
    authCooldownUntil: reauthRequiredReason
      ? undefined
      : authFailure
        ? calculateAuthCooldownUntil(consecutiveAuthFailures)
        : existing.authCooldownUntil,
    consecutiveAuthFailures,
    reauthRequiredReason,
    updatedAt: now,
  };
}

/**
 * Converts account rows to records, refusing the set when a row carries a
 * malformed access or refresh token (typed KeyMaterialError naming the
 * source, the zero-based position in the set, the field and the reason class,
 * with no key text; the row id is not a secret and is named in the source for
 * a single-row read). The tokens are registered with the scrubber first (a
 * row is an owner holding its current tokens; subject to the registry bound),
 * so a refused one is covered too; `complete` marks the rows as the full
 * table, which also releases the owners of rows that no longer exist.
 */
function rowsToAccounts(
  rows: AccountRow[],
  source: string,
  registration: CredentialRegistration,
  complete: boolean,
): AccountRecord[] {
  const accounts = rows.map(rowToAccount);
  registration.syncAll(accounts, complete);
  assertKeyShapes(
    source,
    accounts.flatMap((account, index) =>
      CREDENTIAL_TOKEN_FIELDS.map((field) => ({ index, field, value: account.credentials[field] })),
    ),
  );
  return accounts;
}

function rowToAccount(row: AccountRow): AccountRecord {
  return {
    id: row.id,
    provider: row.provider,
    kind: row.kind,
    name: row.name,
    enabled: row.enabled === 1,
    credentials: parseJsonRecordField("credentials_json", row),
    metadata: normalizeAccountMetadata(row.provider, parseJsonRecordField("metadata_json", row)),
    failureCount: row.failure_count ?? 0,
    lastUsedAt: row.last_used_at ?? undefined,
      lastErrorAt: row.last_error_at ?? undefined,
      rateLimitResetAt: row.rate_limit_reset_at ?? undefined,
      rateLimitBlockedAt: row.rate_limit_blocked_at ?? undefined,
      rateLimitCooldownUntil: row.rate_limit_cooldown_until ?? undefined,
      rateLimitObservedAt: row.rate_limit_observed_at ?? undefined,
      authCooldownUntil: row.auth_cooldown_until ?? undefined,
    consecutiveAuthFailures: row.consecutive_auth_failures ?? 0,
    lastFailureClass: readFailureClass(row.last_failure_class),
    lastFailureCode: row.last_failure_code ?? undefined,
    lastFailureMessage: row.last_failure_message ?? undefined,
    lastFailurePhase: readFailurePhase(row.last_failure_phase),
    reauthRequiredReason: row.reauth_required_reason ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeAccountMetadata(
  provider: ProviderId,
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (provider !== "claude-code") return metadata;

  const normalized = { ...metadata };
  if (!isRecordValue(normalized.cachedUsage)) return normalized;

  const usageFormat = normalized.cachedUsage.format;
  if (usageFormat === CLAUDE_CODE_CACHED_USAGE_FORMAT) return normalized;

  const hasUnknownFormat = usageFormat !== undefined;
  const hasLegacyHeaderMetadata = normalized.rateLimitClaim !== undefined
    || normalized.rateLimitStatus !== undefined;
  if (hasUnknownFormat || hasLegacyHeaderMetadata) {
    delete normalized.cachedUsage;
    delete normalized.cachedUsageAt;
    return normalized;
  }

  // Before format markers existed, OAuth and OpenCode imports already stored
  // percentages. Only response-header snapshots carried ratios, and those
  // always included the rate-limit claim/status metadata handled above.
  return normalized;
}

export type AccountJsonField = "credentials_json" | "metadata_json";

/**
 * A stored account row could not be read back: its credentials_json or
 * metadata_json column does not hold a JSON object. Surfacing this as a
 * typed failure naming the row is deliberate - the previous behavior
 * silently coerced corrupt values to {}, leaving the account loaded with
 * empty credentials that only failed much later as unexplained 401s.
 */
export class CorruptAccountRowError extends Error {
  constructor(
    message: string,
    readonly accountId: string,
    readonly provider: ProviderId,
    readonly kind: AccountKind,
    readonly field: AccountJsonField,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "CorruptAccountRowError";
  }
}

/**
 * V8's JSON.parse SyntaxError messages embed a window of the raw payload
 * around the failure point, so a parser message must never be surfaced:
 * only the failure class and the parse position survive redaction. The
 * redacted cause stays a SyntaxError to preserve the JSON.parse
 * failure-class contract; its message is a fixed fact, never parser
 * output.
 */
function redactJsonParseError(error: unknown): Error {
  if (error instanceof SyntaxError) {
    // Anchor to V8's structured tail: an unanchored /position (\d+)/ can
    // match payload text the parser echoes verbatim (a corrupt cell reading
    // "position 4242" would surface 4242 as a fake parser position). Only a
    // message-final "at position N" (optionally with V8's line/column
    // suffix) is a position the parser itself reported.
    const position = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(errorMessage(error))?.[1];
    return new SyntaxError(
      position ? `JSON parse failed at position ${position}` : "JSON parse failed (invalid JSON)",
    );
  }
  return new Error("JSON parse failed (invalid JSON)");
}

function parseJsonRecordField(field: AccountJsonField, row: AccountRow): Record<string, unknown> {
  const raw = field === "credentials_json" ? row.credentials_json : row.metadata_json;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const redacted = redactJsonParseError(error);
    throw new CorruptAccountRowError(
      `corrupt account row: account ${row.id} (${row.provider}/${row.kind}) has unreadable ${field}: ${redacted.message}`,
      row.id,
      row.provider,
      row.kind,
      field,
      redacted,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CorruptAccountRowError(
      `corrupt account row: account ${row.id} (${row.provider}/${row.kind}) has a non-object ${field} (${
        parsed === null ? "json null" : Array.isArray(parsed) ? "json array" : `json ${typeof parsed}`
      })`,
      row.id,
      row.provider,
      row.kind,
      field,
    );
  }
  return parsed as Record<string, unknown>;
}

function calculateAuthCooldownUntil(consecutiveAuthFailures: number): string {
  const baseMs = 60_000;
  const maxMs = 30 * 60_000;
  const exponent = Math.max(0, consecutiveAuthFailures - 1);
  const delayMs = Math.min(maxMs, baseMs * 2 ** exponent);
  return new Date(Date.now() + delayMs).toISOString();
}

function failureClassFromStatus(status: number): AccountFailureClass | undefined {
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status >= 500) return "transient";
  return undefined;
}

function readFailureClass(value: unknown): AccountFailureClass | undefined {
  return value === "rate_limit" ||
    value === "quota" ||
    value === "auth" ||
    value === "permanent" ||
    value === "transient" ||
    value === "neutral"
    ? value
    : undefined;
}

function readFailurePhase(value: unknown): AccountFailurePhase | undefined {
  return value === "connect" ||
    value === "headers" ||
    value === "startup" ||
    value === "mid_stream" ||
    value === "terminal"
    ? value
    : undefined;
}

function addColumnIfMissing(db: Database, column: string, definition: string): void {
  // Column absence is detected by inspection (the same pragma-first pattern
  // request-logs.ts uses), never by catching: an ALTER TABLE failure such as
  // a locked database or an IO error must propagate loud instead of silently
  // skipping the schema migration.
  const columns = db.query("pragma table_info(accounts)").all() as Array<{ name: string }>;
  if (columns.some((existing) => existing.name === column)) return;
  db.exec(`alter table accounts add column ${column} ${definition}`);
}
