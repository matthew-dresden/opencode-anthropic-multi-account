import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import * as v from "valibot";
import { withDirectoryLock } from "./file-lock";
import { getJsonErrorPosition } from "./parse-error";
import { getConfigDir, getErrorCode } from "./utils";
import { PoolChainConfigSchema } from "./pool-types";
import type { PoolChainConfig } from "./pool-types";

const POOL_CONFIG_FILENAME = "multiauth-pools.json";
const FILE_MODE = 0o600;

function createEmptyConfig(): PoolChainConfig {
  return { pools: [], chains: [] };
}

function getGlobalConfigPath(): string {
  return join(getConfigDir(), POOL_CONFIG_FILENAME);
}

function buildTempPath(targetPath: string): string {
  return `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
}

async function resolveConfigPath(): Promise<string> {
  const projectPath = join(process.cwd(), ".opencode", POOL_CONFIG_FILENAME);
  let probeError: unknown;
  try {
    await fs.access(projectPath);
    return projectPath;
  } catch (error) {
    probeError = error;
  }
  // Fail typed (B-W7-72): only a MISSING project config (ENOENT) falls
  // through to the global file; every other probe failure (EACCES,
  // ENOTDIR, ...) rejects - silently switching the config source ran the
  // plugin on a different pool/chain configuration with zero indication.
  const code = getErrorCode(probeError);
  if (code !== "ENOENT") {
    throw new Error(
      `the project pool/chain config ${projectPath} could not be probed (${code ?? "unknown fs error"}); `
        + "the config source is NOT silently switched to the global file; "
        + "remediation=repair the project .opencode path's permissions or remove the blocker so the project config can be probed",
    );
  }
  return getGlobalConfigPath();
}

async function ensureConfigFileExists(targetPath: string): Promise<void> {
  await fs.mkdir(dirname(targetPath), { recursive: true });
  const emptyContent = `${JSON.stringify(createEmptyConfig(), null, 2)}\n`;
  try {
    await fs.writeFile(targetPath, emptyContent, { flag: "wx", mode: FILE_MODE });
  } catch (error) {
    if (getErrorCode(error) !== "EEXIST") throw error;
  }
}

async function writeAtomicText(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(dirname(targetPath), { recursive: true });
  const tempPath = buildTempPath(targetPath);
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf-8", mode: FILE_MODE });
    await fs.chmod(tempPath, FILE_MODE);
    await fs.rename(tempPath, targetPath);
    await fs.chmod(targetPath, FILE_MODE);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch {}
    throw error;
  }
}

async function withConfigLock<T>(fn: (configPath: string) => Promise<T>): Promise<T> {
  const configPath = await resolveConfigPath();
  await ensureConfigFileExists(configPath);
  return await withDirectoryLock(configPath, () => fn(configPath));
}

function parsePoolChainConfig(content: string, configPath: string): PoolChainConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    // Fail typed (B-W7-23): a malformed pool/chain config is a
    // misconfiguration - silently loading "no pools, no chains" turns
    // cascade failover off with zero indication. The raw parse error is
    // never interpolated: V8's message embeds a window of the file's
    // content around the failure. The surface names the path, the cause
    // class, and the position figure only.
    throw new Error(
      `the pool/chain config ${configPath} is not valid JSON (parse failed at position ${getJsonErrorPosition(error)}); cascade failover is NOT silently disabled; remediation=repair the file or remove it to accept the empty default`,
    );
  }

  const validation = v.safeParse(PoolChainConfigSchema, parsed);
  if (!validation.success) {
    const issues = validation.issues.map((issue) => `${issue.path?.map((p) => String(p.key)).join(".") || "root"}: ${issue.message}`).join("; ");
    throw new Error(`the pool/chain config is invalid: ${issues}; cascade failover is NOT silently disabled`);
  }
  return validation.output;
}

export async function loadPoolChainConfig(): Promise<PoolChainConfig> {
  const path = await resolveConfigPath();
  try {
    const content = await fs.readFile(path, "utf-8");
    return parsePoolChainConfig(content, path) ?? createEmptyConfig();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return createEmptyConfig();
    }
    throw error;
  }
}

export async function savePoolChainConfig(config: PoolChainConfig): Promise<void> {
  await withConfigLock(async (configPath) => {
    const validation = v.safeParse(PoolChainConfigSchema, config);
    if (!validation.success) {
      throw new Error("Invalid pool/chain config payload");
    }
    await writeAtomicText(configPath, `${JSON.stringify(validation.output, null, 2)}\n`);
  });
}
