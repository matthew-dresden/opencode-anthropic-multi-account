import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type AccountSelectionStrategy = "sticky" | "round-robin" | "weighted";
export type LogLevel = "silent" | "info" | "debug";

export interface CliConfig {
  host?: string;
  port?: number;
  databasePath?: string;
  accountSelectionStrategy?: AccountSelectionStrategy;
  softQuotaThresholdPercent?: number;
  planWeights?: Record<string, number>;
  usageRefreshIntervalMs?: number;
  maxConcurrentRequests?: number;
  compactMaxConcurrentRequests?: number;
  maxBodyBytes?: number;
  adminToken?: string;
  logLevel?: LogLevel;
}

export async function loadCliConfig(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliConfig> {
  const configPath = resolveConfigPath(argv, env);
  const fileConfig = await readConfigFile(configPath);
  const defaults = createDefaultCliConfig();

  return {
    host: env.KYOLI_HOST ?? fileConfig.host ?? defaults.host,
    port: readPortArg(argv) ?? readNumber(env.KYOLI_PORT) ?? fileConfig.port ?? defaults.port,
    databasePath: expandPath(
      env.KYOLI_DATABASE_PATH ?? fileConfig.databasePath ?? defaults.databasePath,
    ),
    accountSelectionStrategy:
      readSelectionStrategy(env.KYOLI_ACCOUNT_SELECTION_STRATEGY) ??
      fileConfig.accountSelectionStrategy ??
      defaults.accountSelectionStrategy,
    softQuotaThresholdPercent:
      readNumber(env.KYOLI_SOFT_QUOTA_THRESHOLD_PERCENT) ??
      fileConfig.softQuotaThresholdPercent ??
      defaults.softQuotaThresholdPercent,
    planWeights: readPlanWeightsEnv(env.KYOLI_PLAN_WEIGHTS) ?? fileConfig.planWeights ?? defaults.planWeights,
    usageRefreshIntervalMs:
      readNumber(env.KYOLI_USAGE_REFRESH_INTERVAL_MS) ??
      fileConfig.usageRefreshIntervalMs ??
      defaults.usageRefreshIntervalMs,
    maxConcurrentRequests:
      readInteger(env.KYOLI_MAX_CONCURRENT_REQUESTS) ??
      fileConfig.maxConcurrentRequests ??
      defaults.maxConcurrentRequests,
    compactMaxConcurrentRequests:
      readInteger(env.KYOLI_COMPACT_MAX_CONCURRENT_REQUESTS) ??
      fileConfig.compactMaxConcurrentRequests ??
      defaults.compactMaxConcurrentRequests,
    maxBodyBytes:
      readInteger(env.KYOLI_MAX_BODY_BYTES) ??
      fileConfig.maxBodyBytes ??
      defaults.maxBodyBytes,
    adminToken: env.KYOLI_ADMIN_TOKEN ?? fileConfig.adminToken,
    logLevel: readEnvLogLevel(env.KYOLI_LOG_LEVEL) ?? fileConfig.logLevel ?? defaults.logLevel,
  };
}

export function resolveConfigPath(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return expandPath(readStringArg(argv, "--config") ?? env.KYOLI_CONFIG_PATH ?? defaultConfigPath(env))!;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(configHome, "kyoli-gam", "config.json");
}

export function createDefaultCliConfig(): Required<CliConfig> {
  return {
    host: "127.0.0.1",
    port: 2021,
    databasePath: join("~", ".local", "share", "kyoli-gam", "kyoli.db"),
    accountSelectionStrategy: "round-robin",
    softQuotaThresholdPercent: 95,
    planWeights: {
      max: 3,
      pro: 2,
      free: 1,
    },
    usageRefreshIntervalMs: 300_000,
    maxConcurrentRequests: 0,
    compactMaxConcurrentRequests: 0,
    maxBodyBytes: 64 * 1024 * 1024,
    adminToken: "",
    logLevel: "info",
  };
}

export async function initCliConfig(
  path: string,
  options: { force?: boolean } = {},
): Promise<"created" | "overwritten" | "exists"> {
  const target = expandPath(path)!;
  const existed = await fileExists(target);
  if (existed && !options.force) return "exists";

  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(createDefaultCliConfig(), null, 2)}\n`, "utf-8");
  return existed ? "overwritten" : "created";
}

export class CliConfigError extends Error {
  readonly path: string;

  constructor(path: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Config file could not be loaded: ${path} (${reason}).` +
        ` Fix the config file or recreate it with 'kyoli config init --force'.`,
    );
    this.name = "CliConfigError";
    this.path = path;
  }
}

export class CliEnvConfigError extends Error {
  readonly source: string;

  constructor(source: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Environment config could not be applied: ${source} (${reason}).` +
        ` Fix or unset the environment variable to fall back to the config file and defaults.`,
    );
    this.name = "CliEnvConfigError";
    this.source = source;
  }
}

/** The sanitized parse position (the V8 message's offset figure only —
 * never the message itself, which embeds a content snippet). Tail-anchored:
 * only a message-final "at position N" (optionally with V8's line/column
 * suffix) is a position the parser itself reported — an unanchored match
 * would let payload digits the parser echoes verbatim (a corrupt cell
 * reading "position 4242") masquerade as a parser position. Byte-consistent
 * mirror of the multi-account-core storage.ts helper (the cli has no
 * dependency on that package). */
export function getJsonErrorPosition(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const match = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
  return match === null ? "unknown" : match[1] ?? "unknown";
}

async function readConfigFile(path: string): Promise<CliConfig> {
  const resolvedPath = expandPath(path)!;
  let raw: string;
  try {
    raw = await readFile(resolvedPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw new CliConfigError(path, error);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // The raw parse error is NOT handed to CliConfigError as the reason:
    // V8's message embeds a window of file content at the failure position
    // - a credential fragment if the corruption sits inside adminToken.
    // The sanitized position (the message's position figure only), the
    // convention the accounts storage reader landed for the same class
    // (multi-account-core storage.ts CorruptStorageError's parse arm).
    throw new CliConfigError(path, new Error(`JSON parse failed at position ${getJsonErrorPosition(error)}`));
  }

  if (!readRecord(parsed)) {
    throw new CliConfigError(path, new Error("the top-level value must be a JSON object"));
  }

  return normalizeConfig(parsed, path);
}

function normalizeConfig(value: unknown, path: string): CliConfig {
  const record = readRecord(value);
  if (!record) return {};

  return {
    host: readString(record.host),
    port: readNumber(record.port),
    databasePath: expandPath(readString(record.databasePath)),
    accountSelectionStrategy: readSelectionStrategy(record.accountSelectionStrategy),
    softQuotaThresholdPercent: readNumber(record.softQuotaThresholdPercent),
    planWeights: readPlanWeightsField(record.planWeights, path),
    usageRefreshIntervalMs: readNumber(record.usageRefreshIntervalMs),
    maxConcurrentRequests: readInteger(record.maxConcurrentRequests),
    compactMaxConcurrentRequests: readInteger(record.compactMaxConcurrentRequests),
    maxBodyBytes: readInteger(record.maxBodyBytes),
    adminToken: readString(record.adminToken),
    logLevel: readLogLevelField(record.logLevel, path),
  };
}
async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf-8");
    return true;
  } catch {
    return false;
  }
}

function readStringArg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;

  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function readPortArg(argv: string[]): number | undefined {
  const port = readStringArg(argv, "--port");
  return readNumber(port);
}

function readSelectionStrategy(value: unknown): AccountSelectionStrategy | undefined {
  if (value === "sticky" || value === "round-robin" || value === "weighted") {
    return value;
  }
  return undefined;
}

function readLogLevel(value: unknown): LogLevel | undefined {
  if (value === "silent" || value === "info" || value === "debug") {
    return value;
  }
  return undefined;
}

/**
 * B-W7-89: a stated log level that the loader cannot honor is a config error,
 * not a silent default. `null`/absent stay "unset"; any other non-member
 * value fails typed through the same CliConfigError contract as the rest of
 * the file's load failures.
 */
function readLogLevelField(value: unknown, path: string): LogLevel | undefined {
  if (value === undefined || value === null) return undefined;
  const level = readLogLevel(value);
  if (level !== undefined) return level;
  throw new CliConfigError(
    path,
    new Error(`logLevel must be one of silent|info|debug, got ${JSON.stringify(value) ?? String(value)}.`),
  );
}

/** The env arm of the same contract: an unset or empty variable means unset;
 * a provided-but-invalid value fails typed naming the variable. */
function readEnvLogLevel(value: string | undefined): LogLevel | undefined {
  if (value === undefined || value === "") return undefined;
  const level = readLogLevel(value);
  if (level !== undefined) return level;
  throw new CliEnvConfigError(
    "KYOLI_LOG_LEVEL",
    new Error(`logLevel must be one of silent|info|debug, got ${JSON.stringify(value)}.`),
  );
}

function readPlanWeightsEnv(value: string | undefined): Record<string, number> | undefined {
  if (!value) return undefined;

  const weights: Record<string, number> = {};
  for (const entry of value.split(",")) {
    const [plan, rawWeight] = entry.split("=");
    const weight = readNumber(rawWeight);
    if (!plan || !plan.trim() || weight === undefined || weight <= 0) {
      throw new CliEnvConfigError(
        "KYOLI_PLAN_WEIGHTS",
        new Error(`each entry must be <plan>=<positive number>, got ${JSON.stringify(entry)}.`),
      );
    }
    weights[plan.trim().toLowerCase()] = weight;
  }

  return Object.keys(weights).length > 0 ? weights : undefined;
}

/**
 * B-W7-89: the file arm of the plan-weights contract - a provided value that
 * is not an object, or an entry that is not a positive number, fails typed
 * instead of silently narrowing the pool's weighted selection.
 */
function readPlanWeightsField(value: unknown, path: string): Record<string, number> | undefined {
  if (value === undefined || value === null) return undefined;
  const record = readRecord(value);
  if (!record) {
    throw new CliConfigError(
      path,
      new Error(
        `planWeights must be a JSON object of plan name to positive number, got ${JSON.stringify(value) ?? String(value)}.`,
      ),
    );
  }

  const weights: Record<string, number> = {};
  for (const [plan, rawWeight] of Object.entries(record)) {
    const weight = readNumber(rawWeight);
    if (!plan.trim() || weight === undefined || weight <= 0) {
      throw new CliConfigError(
        path,
        new Error(`planWeights.${plan} must be a positive number, got ${JSON.stringify(rawWeight) ?? String(rawWeight)}.`),
      );
    }
    weights[plan.trim().toLowerCase()] = weight;
  }

  return Object.keys(weights).length > 0 ? weights : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function expandPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.length === 0) return undefined;

  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readInteger(value: unknown): number | undefined {
  const parsed = readNumber(value);
  if (parsed === undefined) return undefined;
  return Math.max(0, Math.floor(parsed));
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
