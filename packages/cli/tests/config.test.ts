import { spawnSync } from "node:child_process";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CliConfigError,
  CliEnvConfigError,
  defaultConfigPath,
  initCliConfig,
  loadCliConfig,
  resolveConfigPath,
} from "../src/config";

const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tsxLoaderPath = fileURLToPath(import.meta.resolve("tsx"));

const testDir = dirname(fileURLToPath(import.meta.url));

describe("loadCliConfig", () => {
  it("loads config from --config", async () => {
    const path = join(testDir, "tmp", "kyoli-config.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        host: "0.0.0.0",
        port: 3030,
        databasePath: "/tmp/kyoli.db",
        accountSelectionStrategy: "weighted",
        softQuotaThresholdPercent: 88,
        planWeights: { max: 5, pro: 2 },
        usageRefreshIntervalMs: 12345,
        maxConcurrentRequests: 12,
        compactMaxConcurrentRequests: 4,
        adminToken: "file-token",
        logLevel: "debug",
      }),
    );

    const config = await loadCliConfig(["kyoli", "serve", "--config", path], {});

    expect(config).toEqual({
      host: "0.0.0.0",
      port: 3030,
      databasePath: "/tmp/kyoli.db",
      accountSelectionStrategy: "weighted",
      softQuotaThresholdPercent: 88,
      planWeights: { max: 5, pro: 2 },
      usageRefreshIntervalMs: 12345,
      maxConcurrentRequests: 12,
      compactMaxConcurrentRequests: 4,
      maxBodyBytes: 64 * 1024 * 1024,
      adminToken: "file-token",
      logLevel: "debug",
    });
  });

  it("lets environment and --port override file config", async () => {
    const path = join(testDir, "tmp", "kyoli-config-override.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        host: "0.0.0.0",
        port: 3030,
        accountSelectionStrategy: "sticky",
        planWeights: { max: 3 },
      }),
    );

    const config = await loadCliConfig(
      ["kyoli", "serve", "--config", path, "--port", "4040"],
      {
        KYOLI_HOST: "127.0.0.1",
        KYOLI_ACCOUNT_SELECTION_STRATEGY: "round-robin",
        KYOLI_PLAN_WEIGHTS: "max=9,pro=4",
        KYOLI_MAX_CONCURRENT_REQUESTS: "7",
        KYOLI_COMPACT_MAX_CONCURRENT_REQUESTS: "3",
        KYOLI_ADMIN_TOKEN: "env-token",
        KYOLI_LOG_LEVEL: "silent",
      },
    );

    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(4040);
    expect(config.accountSelectionStrategy).toBe("round-robin");
    expect(config.planWeights).toEqual({ max: 9, pro: 4 });
    expect(config.maxConcurrentRequests).toBe(7);
    expect(config.compactMaxConcurrentRequests).toBe(3);
    expect(config.adminToken).toBe("env-token");
    expect(config.logLevel).toBe("silent");
  });

  it("expands tilde paths", async () => {
    const path = join(testDir, "tmp", "kyoli-config-tilde.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ databasePath: "~/.local/share/kyoli-gam/test.db" }));

    const config = await loadCliConfig(["kyoli", "serve", "--config", path], {});

    expect(config.databasePath?.startsWith("/")).toBe(true);
    expect(config.databasePath?.endsWith("/.local/share/kyoli-gam/test.db")).toBe(true);
  });

  it("resolves config path from env or default", () => {
    expect(resolveConfigPath(["kyoli"], { KYOLI_CONFIG_PATH: "/tmp/custom.json" })).toBe(
      "/tmp/custom.json",
    );
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "/tmp/config-home" })).toBe(
      "/tmp/config-home/kyoli-gam/config.json",
    );
  });

  it("uses defaults when no config file exists", async () => {
    const path = join(testDir, "tmp", "missing-config.json");
    await unlink(path).catch(() => undefined);

    const config = await loadCliConfig(["kyoli", "serve", "--config", path], {});

    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(2021);
    expect(config.databasePath?.endsWith("/.local/share/kyoli-gam/kyoli.db")).toBe(true);
    expect(config.accountSelectionStrategy).toBe("round-robin");
    expect(config.softQuotaThresholdPercent).toBe(95);
    expect(config.maxConcurrentRequests).toBe(0);
    expect(config.compactMaxConcurrentRequests).toBe(0);
    expect(config.logLevel).toBe("info");
  });

  it("fails typed when the config file contains malformed JSON", async () => {
    const path = join(testDir, "tmp", "kyoli-config-malformed.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{ definitely not json");

    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toBeInstanceOf(
      CliConfigError,
    );
    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toThrow(
      new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*kyoli config init --force`),
    );
  });

  it("keeps the cli config parse failure position-only - a parser message embeds a window of the file content", async () => {
    const path = join(testDir, "tmp", "kyoli-config-credential-corrupt.json");
    await mkdir(dirname(path), { recursive: true });
    // Corruption sits next to a credential-shaped value: the raw V8 parse
    // message embeds the surrounding content window, so the thrown error
    // must never quote it (adminToken is a credential-capable field).
    await writeFile(path, '{"adminToken": "canary-1a2b3c4d", "lanes": ##}');

    const error = await loadCliConfig(["kyoli", "serve", "--config", path], {}).then(
      () => {
        throw new Error("the corrupt config must fail typed");
      },
      (loaded: unknown) => loaded,
    );

    expect(error).toBeInstanceOf(CliConfigError);
    const message = (error as Error).message;
    expect(message).toContain(path);
    expect(message).toContain("kyoli config init --force");
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("1a2b3c4d");
    expect(message).not.toContain("adminToken");
    expect(message).not.toContain("##");
    expect(message).not.toContain('"lanes"');
    expect(message).not.toContain("Unexpected token");
    expect(message).not.toContain("is not valid JSON");
    expect(message).toMatch(/JSON parse failed at position/);
  });

  it("carries the parse-failure position when the parser message exposes one", async () => {
    const path = join(testDir, "tmp", "kyoli-config-credential-truncated.json");
    await mkdir(dirname(path), { recursive: true });
    // A dropped quote inside the token value: V8's message for this class
    // carries the failure offset, so the sanitized reason keeps the number.
    await writeFile(path, '{"adminToken": "canary-1a2b3c4d, "lanes": 1}');

    const error = await loadCliConfig(["kyoli", "serve", "--config", path], {}).then(
      () => {
        throw new Error("the corrupt config must fail typed");
      },
      (loaded: unknown) => loaded,
    );

    expect(error).toBeInstanceOf(CliConfigError);
    const message = (error as Error).message;
    expect(message).toContain(path);
    expect(message).toContain("kyoli config init --force");
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("1a2b3c4d");
    expect(message).not.toContain("adminToken");
    expect(message).toMatch(/JSON parse failed at position \d+/);
  });

  it("fails typed when the config file is not a JSON object", async () => {
    const path = join(testDir, "tmp", "kyoli-config-array.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "[]");

    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toBeInstanceOf(
      CliConfigError,
    );
    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toThrow(/JSON object/);
  });

  it("fails typed when the config file is unreadable", async () => {
    const path = join(testDir, "tmp", "kyoli-config-unreadable.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ port: 3030 }));
    await chmod(path, 0o000);

    try {
      await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toBeInstanceOf(
        CliConfigError,
      );
      await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toThrow(
        new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
    } finally {
      await chmod(path, 0o644);
    }
  });

  it("initializes config without overwriting unless forced", async () => {
    const path = join(testDir, "tmp", "kyoli-config-init.json");
    await unlink(path).catch(() => undefined);

    expect(await initCliConfig(path)).toBe("created");
    expect(await initCliConfig(path)).toBe("exists");
    expect(await initCliConfig(path, { force: true })).toBe("overwritten");

    const config = await loadCliConfig(["kyoli", "--config", path], {});
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(2021);
    expect(config.softQuotaThresholdPercent).toBe(95);
  });

  it("repairs a corrupt config file through the advertised remediation (kyoli config init --force)", async () => {
    const path = join(testDir, "tmp", "kyoli-config-repair.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{ corrupt");

    const result = spawnSync(
      process.execPath,
      ["--conditions=source", "--import", tsxLoaderPath, cliPath, "config", "init", "--force", "--config", path],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const config = await loadCliConfig(["kyoli", "serve", "--config", path], {});
    expect(config.port).toBe(2021);
  });
});

describe("B-W7-89: malformed config values fail typed instead of silently defaulting", () => {
  it("rejects a bogus KYOLI_LOG_LEVEL environment value by name", async () => {
    const error = await loadCliConfig(["kyoli", "serve"], { KYOLI_LOG_LEVEL: "bogus" }).then(
      () => {
        throw new Error("the bogus env log level must fail typed");
      },
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(CliEnvConfigError);
    const message = (error as Error).message;
    expect(message).toContain("KYOLI_LOG_LEVEL");
    expect(message).toContain('"bogus"');
    expect(message).toMatch(/silent\|info\|debug/);
    expect(message).toMatch(/config file|default/);
  });

  it("rejects a malformed KYOLI_PLAN_WEIGHTS entry by name", async () => {
    const error = await loadCliConfig(["kyoli", "serve"], { KYOLI_PLAN_WEIGHTS: "pro=two" }).then(
      () => {
        throw new Error("the malformed env plan weights must fail typed");
      },
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(CliEnvConfigError);
    const message = (error as Error).message;
    expect(message).toContain("KYOLI_PLAN_WEIGHTS");
    expect(message).toContain('"pro=two"');
    expect(message).toMatch(/positive number/);
  });

  it("rejects a partially valid KYOLI_PLAN_WEIGHTS value instead of silently keeping one plan", async () => {
    await expect(
      loadCliConfig(["kyoli", "serve"], { KYOLI_PLAN_WEIGHTS: "pro=2,max=oops" }),
    ).rejects.toBeInstanceOf(CliEnvConfigError);
    await expect(
      loadCliConfig(["kyoli", "serve"], { KYOLI_PLAN_WEIGHTS: "pro=2,max=oops" }),
    ).rejects.toThrow(/max=oops/);
  });

  it("rejects a file logLevel that is not one of silent|info|debug through CliConfigError", async () => {
    const path = join(testDir, "tmp", "kyoli-config-bogus-loglevel.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ logLevel: "bogus" }));

    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toBeInstanceOf(
      CliConfigError,
    );
    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toThrow(
      /logLevel must be one of silent\|info\|debug/,
    );
    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toThrow(
      new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*kyoli config init --force`),
    );
  });

  it("rejects file planWeights entries that are not positive numbers", async () => {
    const path = join(testDir, "tmp", "kyoli-config-bogus-planweights.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ planWeights: { pro: "abc", max: 2 } }));

    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toBeInstanceOf(
      CliConfigError,
    );
    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toThrow(
      /planWeights\.pro must be a positive number/,
    );
  });

  it("rejects a file planWeights value that is not an object", async () => {
    const path = join(testDir, "tmp", "kyoli-config-planweights-shape.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ planWeights: "pro=2" }));

    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toBeInstanceOf(
      CliConfigError,
    );
    await expect(loadCliConfig(["kyoli", "serve", "--config", path], {})).rejects.toThrow(
      /planWeights must be a JSON object of plan name to positive number/,
    );
  });

  it("keeps valid log level and plan weights loading unchanged", async () => {
    const path = join(testDir, "tmp", "kyoli-config-valid-loudness.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ logLevel: "debug", planWeights: { pro: 2, max: "5" } }));

    const config = await loadCliConfig(["kyoli", "serve", "--config", path], {
      KYOLI_LOG_LEVEL: "silent",
      KYOLI_PLAN_WEIGHTS: "pro=3,free=1",
    });

    expect(config.logLevel).toBe("silent");
    expect(config.planWeights).toEqual({ pro: 3, free: 1 });
  });

  it("keeps an empty environment value meaning unset for the log level", async () => {
    const config = await loadCliConfig(["kyoli", "serve"], { KYOLI_LOG_LEVEL: "" });

    expect(config.logLevel).toBe("info");
  });
});
