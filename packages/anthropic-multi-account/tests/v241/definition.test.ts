import { promises as fs } from "node:fs";
import { join } from "node:path";
import { AuthMigrationReadError } from "opencode-multi-account-core";
import { afterEach, describe, expect, test, vi } from "vitest";
import { HostContractError } from "../../src/v241/errors";
import { ANTHROPIC_OAUTH_ADAPTER } from "../../src/shared/constants";
import { createMockClient, createV241Ctx, readStorageFile, setupTestEnv } from "../helpers";

// The exact contract opencode v2.4.x enforces on a plugin's default export (verified
// against 2.4.5): the default export must be an OBJECT carrying a string `id` plus an
// `effect` or `setup` function. A bare function default (the pre-2.4 `ClaudeMultiAuthPlugin`
// shape) fails to load with LoadError "Plugin must export a default definition with an
// id and an effect or setup function".
const mod = await import("../../src/index");
const definition = mod.default as unknown as { id?: unknown; setup?: (ctx: unknown) => Promise<unknown> };

describe("v2.4.x plugin definition (package default export)", () => {
  test("is an object, not a function", () => {
    expect(definition).toBeTypeOf("object");
    expect(definition).not.toBeNull();
    expect(definition).not.toBeTypeOf("function");
  });

  test("has a string id", () => {
    expect(typeof definition?.id).toBe("string");
    expect(definition?.id).toBe("anthropic-multi-account");
  });

  test("has a setup function", () => {
    expect(typeof definition?.setup).toBe("function");
  });

  test("named pre-2.4 export ClaudeMultiAuthPlugin is preserved for older hosts", () => {
    expect(typeof mod.ClaudeMultiAuthPlugin).toBe("function");
  });
});

describe("v2.4.x plugin definition setup: the log and auth-sync channels are real", () => {
  const keyIntegration = [{ id: "anthropic", connections: [{ method: "key" }] }];
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup?.();
    cleanup = undefined;
  });

  async function isolate(): Promise<void> {
    cleanup = (await setupTestEnv()).cleanup;
  }

  test("a coexistence warning is observable on the host client sink", async () => {
    await isolate();
    const client = createMockClient();
    const { ctx } = createV241Ctx({ integrations: keyIntegration, client });

    await definition.setup!(ctx);

    expect(client.logs).toHaveLength(1);
    expect(client.logs[0]).toMatchObject({
      service: ANTHROPIC_OAUTH_ADAPTER.serviceLogName,
      level: "warn",
    });
    expect(client.logs[0]!.message).toContain("API-key credential");
  });

  test("the warning reaches stderr when the host sink rejects", async () => {
    await isolate();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const client = createMockClient();
    client.app.log = async () => {
      throw new Error("sink down");
    };
    const { ctx } = createV241Ctx({ integrations: keyIntegration, client });

    await definition.setup!(ctx);

    expect(write.mock.calls.map((call) => String(call[0])).join("")).toContain("warn: An API-key credential");
  });

  test("without a host client the warning goes to a stderr-backed client", async () => {
    await isolate();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { ctx } = createV241Ctx({ integrations: keyIntegration });

    await definition.setup!(ctx);

    expect(write.mock.calls.map((call) => String(call[0])).join("")).toContain("warn: An API-key credential");
  });

  test("a listing failure is logged at error level with a remediation; registration still completes", async () => {
    await isolate();
    const client = createMockClient();
    const { ctx, integrationTransformCbs, sessionHookCalls } = createV241Ctx({
      client,
      list: async () => {
        throw new Error("host unavailable");
      },
    });

    await definition.setup!(ctx);

    expect(integrationTransformCbs).toHaveLength(1);
    expect(sessionHookCalls).toHaveLength(2);
    expect(client.logs).toHaveLength(1);
    expect(client.logs[0]!.level).toBe("error");
    expect(client.logs[0]!.message).toContain("host unavailable");
    expect(client.logs[0]!.message).toMatch(/Remediation:/);
  });

  test("host-shape drift in the listing is logged at error level, never silently skipped", async () => {
    await isolate();
    const client = createMockClient();
    const { ctx } = createV241Ctx({ client, integrations: { not: "an array" } });

    await definition.setup!(ctx);

    expect(client.logs).toHaveLength(1);
    expect(client.logs[0]!.level).toBe("error");
    expect(client.logs[0]!.message).toMatch(/list\(\)/);
  });

  test("a corrupt auth.json makes setup reject with the typed seed failure and leaves the pool store absent", async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    await fs.writeFile(join(env.dir, "auth.json"), "{ this is not json", "utf-8");
    const { ctx } = createV241Ctx({ client: createMockClient() });

    const failure = await definition.setup!(ctx).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(AuthMigrationReadError);
    expect((failure as AuthMigrationReadError).reason).toBe("corrupt");
    await expect(readStorageFile(env.dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a malformed ctx.client fails setup typed", async () => {
    await isolate();
    const { ctx } = createV241Ctx({ client: { app: {} } as never });
    await expect(definition.setup!(ctx)).rejects.toBeInstanceOf(HostContractError);
  });
});
