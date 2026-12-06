import { afterEach, describe, test, expect, vi } from "vitest";
import {
  clientLog,
  createCoexistenceCheck,
  defaultListIntegrations,
} from "../../src/v241/coexistence";
import { HostContractError } from "../../src/v241/errors";
import { ANTHROPIC_OAUTH_ADAPTER } from "../../src/shared/constants";
import { createMockClient } from "../helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("api-key coexistence alert (the no-money directive)", () => {
  const anthropicWithKey = [
    { id: "anthropic", connections: [{ method: "key", label: "sk-fixture-secret" }] },
  ];
  const anthropicPoolOnly = [
    { id: "anthropic", connections: [{ method: "oauth" }] },
  ];

  test("a key-shape credential on anthropic fires a warn with remediation, never the key value", async () => {
    const client = createMockClient();
    const check = createCoexistenceCheck({
      listIntegrations: async () => anthropicWithKey,
      log: clientLog(client),
    });
    await check();
    expect(client.logs.length).toBe(1);
    expect(client.logs[0]?.level).toBe("warn");
    const line = JSON.stringify(client.logs[0]);
    expect(line.toLowerCase()).toContain("api-key");
    expect(line.toLowerCase()).toContain("remove");
    expect(line.toLowerCase()).toContain("pool");
    expect(line).not.toContain("sk-fixture-secret");
  });

  test("pool-only (oauth) does not warn", async () => {
    const client = createMockClient();
    const check = createCoexistenceCheck({
      listIntegrations: async () => anthropicPoolOnly,
      log: clientLog(client),
    });
    await check();
    expect(client.logs.length).toBe(0);
  });

  test("a key on a non-anthropic integration does not warn", async () => {
    const client = createMockClient();
    const check = createCoexistenceCheck({
      listIntegrations: async () => [{ id: "openai", connections: [{ method: "key" }] }],
      log: clientLog(client),
    });
    await check();
    expect(client.logs.length).toBe(0);
  });

  test("listing failures surface to the caller instead of silently disabling the check", async () => {
    const client = createMockClient();
    const check = createCoexistenceCheck({
      listIntegrations: async () => {
        throw new Error("host unavailable");
      },
      log: clientLog(client),
    });
    await expect(check()).rejects.toThrow("host unavailable");
    expect(client.logs).toHaveLength(0);
  });

  test("the remediation names the verified logout command (opencode 2.4.5: auth logout [<target>] [<credential>] opens an account picker)", async () => {
    const client = createMockClient();
    await createCoexistenceCheck({
      listIntegrations: async () => anthropicWithKey,
      log: clientLog(client),
    })();
    expect(client.logs[0]?.message).toContain("opencode auth logout anthropic");
    expect(client.logs[0]?.message).toContain("account picker");
  });
});

describe("clientLog (log delivery must not vanish)", () => {
  test("delivers on the client sink under the adapter's service log name", async () => {
    const client = createMockClient();
    await clientLog(client)({ level: "info", message: "hello", extra: { k: "v" } });
    expect(client.logs).toEqual([
      { service: ANTHROPIC_OAUTH_ADAPTER.serviceLogName, level: "info", message: "hello", extra: { k: "v" } },
    ]);
  });

  test("re-emits to stderr when the sink rejects", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const client = createMockClient();
    client.app.log = async () => {
      throw new Error("sink down");
    };
    await clientLog(client)({ level: "warn", message: "must be seen" });
    const written = write.mock.calls.map((call) => String(call[0])).join("");
    expect(written).toContain("warn: must be seen");
  });
});

describe("defaultListIntegrations (host-shape drift fails typed)", () => {
  test("maps a well-formed host listing", async () => {
    const list = defaultListIntegrations({
      integration: {
        list: async () => [
          { id: "anthropic", connections: [{ method: "key" }] },
          { id: "openai" },
        ],
      },
    });
    await expect(list()).resolves.toEqual([
      { id: "anthropic", connections: [{ method: "key" }] },
      { id: "openai", connections: undefined },
    ]);
  });

  test.each([
    ["the domain has no list()", { integration: {} }],
    ["list() resolves a non-array", { integration: { list: async () => ({ items: [] }) } }],
    ["a record has no string id", { integration: { list: async () => [{ connections: [] }] } }],
    ["a record has an empty id", { integration: { list: async () => [{ id: "" }] } }],
    ["connections is not an array", { integration: { list: async () => [{ id: "anthropic", connections: "key" }] } }],
    ["a connection is not an object", { integration: { list: async () => [{ id: "anthropic", connections: ["key"] }] } }],
  ])("rejects with HostContractError when %s", async (_label, ctx) => {
    const list = defaultListIntegrations(ctx);
    const failure = await list().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(HostContractError);
    expect((failure as HostContractError).message).toMatch(/Remediation:/);
  });
});
