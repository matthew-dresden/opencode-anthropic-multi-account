import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import * as v from "valibot";
import { PluginConfigSchema } from "./types";
// The parse-position helper lives in a dependency-free leaf module: utils
// imports config, so config must not transitively import utils.
import { getJsonErrorPosition } from "./parse-error";
import type { PluginConfig } from "./types";

export type CoreConfig = Pick<PluginConfig, "quiet_mode" | "debug">;

const DEFAULT_CONFIG_FILENAME = "multiauth-config.json";
const DEFAULT_CONFIG: PluginConfig = v.parse(PluginConfigSchema, {});

export interface ConfigLoader {
  getConfig(): PluginConfig;
  loadConfig(): Promise<PluginConfig>;
  resetConfigCache(): void;
  updateConfigField<K extends keyof PluginConfig>(key: K, value: PluginConfig[K]): Promise<void>;
}

function getConfigDir(): string {
  return process.env.OPENCODE_CONFIG_DIR
    || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
}

function parseConfig(raw: unknown): PluginConfig {
  const result = v.safeParse(PluginConfigSchema, raw);
  if (!result.success) {
    // Fail typed (B-W7-21): a schema-invalid config is a misconfiguration -
    // silently becoming defaults quietly turns off claims, quotas, and
    // refresh. The caller surfaces the path and the cause.
    const issues = result.issues.map((issue) => `${issue.path?.map((p) => String(p.key)).join(".") || "root"}: ${issue.message}`).join("; ");
    throw new Error(`the plugin config is invalid: ${issues}`);
  }
  return result.output;
}

export function createConfigLoader(filename: string = DEFAULT_CONFIG_FILENAME): ConfigLoader {
  let cachedConfig: PluginConfig | null = null;

  function getConfigPath(): string {
    return join(getConfigDir(), filename);
  }

  async function loadConfig(): Promise<PluginConfig> {
    if (cachedConfig) return cachedConfig;

    const path = getConfigPath();
    let content: string;
    try {
      content = await fs.readFile(path, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        cachedConfig = DEFAULT_CONFIG;
        return cachedConfig;
      }
      // Fail typed (B-W7-21): an unreadable config never silently becomes
      // defaults - claims, quotas, and refresh would quietly turn off.
      throw new Error(
        `the plugin config ${path} is unreadable (${error instanceof Error ? error.message : String(error)}); remediation=repair the file or remove it to accept the defaults`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      // The raw parse error is never interpolated: V8's message embeds a
      // window of the file's content around the failure (whatever that file
      // later holds). The surface names the path, the cause class, and the
      // parse position figure only (the tail-anchored extraction).
      throw new Error(
        `the plugin config ${path} is not valid JSON (parse failed at position ${getJsonErrorPosition(error)}); remediation=repair the file or remove it to accept the defaults`,
      );
    }
    cachedConfig = parseConfig(parsed);

    return cachedConfig;
  }

  function getConfig(): PluginConfig {
    return cachedConfig ?? DEFAULT_CONFIG;
  }

  function resetConfigCache(): void {
    cachedConfig = null;
  }

  async function updateConfigField<K extends keyof PluginConfig>(
    key: K,
    value: PluginConfig[K],
  ): Promise<void> {
    const path = getConfigPath();

    let existing: Record<string, unknown> = {};
    let existingContent: string | undefined;
    try {
      existingContent = await fs.readFile(path, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Fail typed (B-W7-22): an unreadable config must never be replaced
        // by a one-field file - that destroys every other field on disk.
        throw new Error(
          `the plugin config ${path} is unreadable; refusing the one-field update over it (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    if (existingContent !== undefined) {
      try {
        existing = JSON.parse(existingContent) as Record<string, unknown>;
      } catch (error) {
        // Fail typed (B-W7-22): a malformed config must never be rewritten
        // with only the updated field - that silently destroys the rest.
        // The raw parse error is never interpolated: V8's message embeds a
        // window of the file's content around the failure. The surface
        // names the path, the cause class, and the position figure only.
        throw new Error(
          `the plugin config ${path} is not valid JSON (parse failed at position ${getJsonErrorPosition(error)}); refusing the one-field update that would destroy it; remediation=repair the file or remove it to accept the defaults`,
        );
      }
    }

    existing[key] = value;

    await fs.mkdir(dirname(path), { recursive: true });
    const content = `${JSON.stringify(existing, null, 2)}\n`;
    const tempPath = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await fs.writeFile(tempPath, content, "utf-8");
      await fs.rename(tempPath, path);
    } catch (error) {
      try {
        await fs.unlink(tempPath);
      } catch {}
      throw error;
    }

    resetConfigCache();
    await loadConfig();
  }

  return {
    getConfig,
    loadConfig,
    resetConfigCache,
    updateConfigField,
  };
}

let defaultLoader = createConfigLoader();

export function initCoreConfig(filename: string): void {
  defaultLoader = createConfigLoader(filename);
}

export async function loadConfig(): Promise<PluginConfig> {
  return defaultLoader.loadConfig();
}

export function getConfig(): PluginConfig {
  return defaultLoader.getConfig();
}

export function resetConfigCache(): void {
  defaultLoader.resetConfigCache();
}

/**
 * @deprecated Provider-scoped config should use createConfigLoader() instead.
 * Kept as a no-op for backward compatibility with external consumers.
 */
export function setConfigGetter(_getter: () => PluginConfig): void {
}

export async function updateConfigField<K extends keyof PluginConfig>(
  key: K,
  value: PluginConfig[K],
): Promise<void> {
  await defaultLoader.updateConfigField(key, value);
}
