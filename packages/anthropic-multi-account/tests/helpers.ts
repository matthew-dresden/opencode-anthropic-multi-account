import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { vi } from "vitest";
import { ACCOUNTS_FILENAME } from "../src/shared/constants";
import type { PluginClient, AccountStorage } from "../src/shared/types";
import type { IntegrationEditor, PluginContext } from "../src/v241/types";

export function createTestDir(): string {
  return join(tmpdir(), `multiauth-test-${randomBytes(8).toString("hex")}`);
}

export async function setupTestEnv(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = createTestDir();
  await fs.mkdir(dir, { recursive: true });

  process.env.OPENCODE_CONFIG_DIR = dir;

  return {
    dir,
    cleanup: async () => {
      delete process.env.OPENCODE_CONFIG_DIR;
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch { }
    },
  };
}

export function createMockClient(): PluginClient & {
  logs: Array<{ service: string; level: string; message: string; extra?: Record<string, unknown> }>;
} {
  const logs: Array<{ service: string; level: string; message: string; extra?: Record<string, unknown> }> = [];

  return {
    logs,
    auth: {
      set: async () => {},
    },
    tui: {
      showToast: async () => {},
    },
    app: {
      log: async (params) => {
        logs.push({
          service: params.body.service,
          level: params.body.level,
          message: params.body.message,
          ...(params.body.extra !== undefined ? { extra: params.body.extra } : {}),
        });
      },
    },
  };
}

export function createEmptyStorage(): AccountStorage {
  return { version: 1, accounts: [] };
}

export function createTestStorage(count: number): AccountStorage {
  const accounts = Array.from({ length: count }, (_, i) => ({
    uuid: `test-uuid-${i}`,
    email: `test${i}@example.com`,
    planTier: "",
    refreshToken: `refresh-token-${i}`,
    addedAt: Date.now() - (count - i) * 1000,
    lastUsed: Date.now() - (count - i) * 1000,
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
  }));

  return {
    version: 1,
    accounts,
    activeAccountUuid: accounts[0]?.uuid,
  };
}

// ─── Pool store readers (shared by the v241 suites) ──────────────

export interface StoredAccountRecord {
  uuid?: string;
  email?: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  rateLimitResetAt?: number;
  consecutiveAuthFailures?: number;
}

export interface StorageFile {
  accounts: StoredAccountRecord[];
  activeAccountUuid?: string;
}

/** Reads the pool store under `dir`; a missing file rejects (ENOENT) so absence is never read as emptiness. */
export async function readStorageFile(dir: string): Promise<StorageFile> {
  const raw = await fs.readFile(join(dir, ACCOUNTS_FILENAME), "utf-8");
  return JSON.parse(raw) as StorageFile;
}

/** Like readStorageFile, but a missing pool store file reads as an empty pool (for "pool untouched" assertions). */
export async function readStorageFileOrEmpty(dir: string): Promise<StorageFile> {
  try {
    return await readStorageFile(dir);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return { accounts: [], activeAccountUuid: undefined };
    }
    throw error;
  }
}

// The polling bound for waitForStorage comes from the environment so a loaded
// machine can widen it without editing tests; the named defaults live here once.
const DEFAULT_STORAGE_POLL_TIMEOUT_MS = 2_000;
const DEFAULT_STORAGE_POLL_INTERVAL_MS = 5;

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer (milliseconds); received "${raw}"`);
  }
  return parsed;
}

export function getStoragePollBounds(): { timeoutMs: number; intervalMs: number } {
  return {
    timeoutMs: readPositiveIntegerEnv("TEST_STORAGE_POLL_TIMEOUT_MS", DEFAULT_STORAGE_POLL_TIMEOUT_MS),
    intervalMs: readPositiveIntegerEnv("TEST_STORAGE_POLL_INTERVAL_MS", DEFAULT_STORAGE_POLL_INTERVAL_MS),
  };
}

/** Polls the pool store until `predicate` holds; fails with the last observed read error on timeout. */
export async function waitForStorage(
  dir: string,
  predicate: (storage: StorageFile) => boolean,
): Promise<StorageFile> {
  const { timeoutMs, intervalMs } = getStoragePollBounds();
  const deadline = Date.now() + timeoutMs;
  let lastReadError: unknown;
  while (Date.now() < deadline) {
    try {
      const storage = await readStorageFile(dir);
      if (predicate(storage)) return storage;
    } catch (error) {
      lastReadError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const detail = lastReadError instanceof Error ? ` (last read error: ${lastReadError.message})` : "";
  throw new Error(`pool store under ${dir} did not reach the expected state within ${timeoutMs}ms${detail}`);
}

// ─── v2.4.x plugin context builder ───────────────────────────────

export type SessionHookCall = {
  name: string;
  callback: (event: never) => Promise<void>;
  options?: { providerID?: string };
};

export interface V241CtxOptions {
  /** Integrations returned by `ctx.integration.list()`; defaults to none. */
  integrations?: unknown;
  /** Host client exposed as `ctx.client`; omitted when undefined. */
  client?: PluginClient;
  /** Replaces `ctx.integration.list` (e.g. to reject). */
  list?: () => Promise<unknown>;
}

/** A recording stand-in for the opencode 2.4.x promise plugin context. */
export function createV241Ctx(options: V241CtxOptions = {}) {
  const integrationTransformCbs: Array<(editor: IntegrationEditor) => void> = [];
  const sessionHookCalls: SessionHookCall[] = [];
  const ctx = {
    integration: {
      transform: vi.fn(async (callback: (editor: IntegrationEditor) => void) => {
        integrationTransformCbs.push(callback);
      }),
      list: options.list ?? (async () => options.integrations ?? []),
    },
    session: {
      hook: vi.fn(async (name: string, callback: SessionHookCall["callback"], hookOptions?: { providerID?: string }) => {
        sessionHookCalls.push({ name, callback, options: hookOptions });
      }),
    },
    ...(options.client !== undefined ? { client: options.client } : {}),
  };
  return { ctx: ctx as unknown as PluginContext, integrationTransformCbs, sessionHookCalls };
}
