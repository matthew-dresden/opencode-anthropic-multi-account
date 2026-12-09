import { describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, ProviderAdapter } from "@kyoli-gam/core";
import { MemoryAccountStore } from "@kyoli-gam/core";
import { createGateway, serveGateway } from "../src";
import {
  assertNoKeyIn,
  enterProcess,
  fabricateKey,
  malformedKeyCases,
  nestedCauseError,
  nodeHeaderError,
  type MalformedKeyCase,
} from "../../multi-account-core/tests/support/key-fixtures";

const CASES = malformedKeyCases();

function throwingProvider(error: unknown): ProviderAdapter {
  return {
    id: "codex",
    displayName: "codex",
    routes: ["/v1/responses"],
    listModels: async () => [],
    handleRequest: async () => {
      throw error;
    },
  };
}

describe("in these cases a malformed key is absent from the gateway client response and from console.error and console.warn output (gateway)", () => {
  const THROWN: Array<[string, (key: string) => Error]> = [
    ["the real Node header error (key in the message)", (key) => nodeHeaderError(`Bearer ${key}`)],
    ["an error with the key in a 3-deep cause chain", (key) => nestedCauseError(key)],
  ];
  const MATRIX = THROWN.flatMap(([thrownLabel, build]) => CASES.map((c) => [`${thrownLabel}: ${c.label}`, c, build] as const));

  it.each(MATRIX)("an upstream error carrying the key is not relayed to the client or to console.error and console.warn: %s", async (_label, testCase: MalformedKeyCase, build) => {
    enterProcess(testCase);
    const consoleOutput: string[] = [];
    const capture = (...args: unknown[]): void => {
      consoleOutput.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(capture);
    const server = await serveGateway({
      config: { host: "127.0.0.1", port: 0 },
      accounts: new MemoryAccountStore(),
      providers: [throwingProvider(build(testCase.key))],
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hi" }),
      });
      const text = await response.text();
      expect(response.status).toBeGreaterThanOrEqual(400);
      assertNoKeyIn("gateway response body", testCase, text);
      assertNoKeyIn("console output", testCase, consoleOutput.join("\n"));
    } finally {
      server.stop(true);
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});

describe("the Authorization-header fallback session key carries no 12-character window of the key; header:<value> ids from the explicit session headers are a separate documented branch (gateway)", () => {
  it("the fallback session key built from an Authorization header carries no 12-character window of the key", async () => {
    const key = fabricateKey(64);
    let seen: GatewayRequestContext | undefined;
    const provider: ProviderAdapter = {
      id: "codex",
      displayName: "codex",
      routes: ["/v1/responses"],
      listModels: async () => [],
      handleRequest: async (context) => {
        seen = context;
        return Response.json({ ok: true });
      },
    };
    const gateway = createGateway({ accounts: new MemoryAccountStore(), providers: [provider] });
    const call = async (authorization: string): Promise<string> => {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hi" }),
      }));
      expect(response.status).toBe(200);
      return seen?.sessionKey ?? "";
    };

    const first = await call(`Bearer ${key}`);
    const again = await call(`Bearer ${key}`);
    const other = await call(`Bearer ${fabricateKey(64)}`);

    expect(first.startsWith("fallback:")).toBe(true);
    for (let i = 0; i + 12 <= key.length; i += 1) {
      expect(first.includes(key.slice(i, i + 12)), `session key must not carry the key characters at offset ${i}`).toBe(false);
    }
    expect(first).toBe(again);
    expect(first).not.toBe(other);
  });
});
