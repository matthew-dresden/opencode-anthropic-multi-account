import { describe, expect, it, vi } from "vitest";
import { fetchCodexRateLimitResetCredits } from "../src/reset-credits";
import { MemoryAccountStore, StickyAccountPool, type AccountExecutionTraceEvent, type AccountRecord } from "@kyoli-gam/core";
import { createCodexChatGPTProvider } from "../src";
import {
  assertNoKeyIn,
  fabricateKey,
  malformedKeyCases,
  serializeEverything,
} from "../../../multi-account-core/tests/support/key-fixtures";

const CASES = malformedKeyCases();

// A custom account store that does not validate (the production stores refuse a
// malformed token on create and update, and the SQLite store also on read): it
// hands the provider a token that bypassed those checks, so the request-time
// defence is exercised on its own.
class UnvalidatedAccountStore extends MemoryAccountStore {
  constructor(private readonly poisonedAccessToken: string) {
    super();
  }

  private poison(account: AccountRecord): AccountRecord {
    return { ...account, credentials: { ...account.credentials, accessToken: this.poisonedAccessToken } };
  }

  override async list(): Promise<AccountRecord[]> {
    return (await super.list()).map((account) => this.poison(account));
  }

  override async get(id: string): Promise<AccountRecord | undefined> {
    const account = await super.get(id);
    return account && this.poison(account);
  }

  override async listByProvider(provider: Parameters<MemoryAccountStore["listByProvider"]>[0]): Promise<AccountRecord[]> {
    return (await super.listByProvider(provider)).map((account) => this.poison(account));
  }
}

describe("in these cases a malformed access token is absent from the error, the trace event and the response (codex-chatgpt provider)", () => {
  it.each(CASES.map((c) => [c.label, c] as const))("the upstream header build fails with output free of key text: %s", async (_label, testCase) => {
    const store = new UnvalidatedAccountStore(testCase.key);
    await store.create({
      provider: "codex",
      kind: "oauth",
      credentials: {
        accessToken: "access-token-placeholder-0001",
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: "refresh-token-for-key-leak-test",
        accountId: "acct_test",
      },
    });
    const trace: AccountExecutionTraceEvent[] = [];
    const consoleOutput: string[] = [];
    const spies = (["error", "warn", "log", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleOutput.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
      }),
    );
    const provider = createCodexChatGPTProvider({
      accounts: new StickyAccountPool(store),
      fetch: async () => new Response("unexpected: the request must never reach the upstream", { status: 200 }),
      onTrace: (event) => trace.push(event),
    });

    let thrown: unknown;
    let responseText = "";
    try {
      const response = await provider.handleRequest({
        request: new Request("http://127.0.0.1:2021/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-5.6-sol", input: "hello" }),
        }),
        route: "/v1/responses",
        sessionKey: "session-key-leak",
        body: { model: "gpt-5.6-sol", input: "hello" },
        model: "gpt-5.6-sol",
      });
      responseText = await response.text();
    } catch (error) {
      thrown = error;
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(responseText).not.toContain("unexpected: the request must never reach the upstream");
    assertNoKeyIn("provider error", testCase, serializeEverything(thrown));
    assertNoKeyIn("provider response", testCase, responseText);
    assertNoKeyIn("provider trace", testCase, JSON.stringify(trace));
    assertNoKeyIn("console output", testCase, consoleOutput.join("\n"));
  });
});

describe("an upstream error text that echoes a credential is scrubbed: a plain-text body, where summarizeText truncates and the credential straddles the cut, and a JSON message, which is not truncated (reset credits)", () => {
  it.each([["plain-text body", false], ["JSON message", true]])("%s", async (_label, asJson) => {
    const key = fabricateKey(48);
    const testCase = { label: "straddling key", key, segments: [key], hostRejects: false };
    // summarizeText cuts at 240 characters (237 + "..."): the key starts 12 characters before the cut.
    const text = `${"a ".repeat(112)}${"b".repeat(1)}${key}${" tail text".repeat(10)}`;
    const body = asJson ? JSON.stringify({ error: { message: text } }) : text;
    const fetchImpl = (async () => new Response(body, { status: 401 })) as unknown as typeof fetch;
    const thrown = await fetchCodexRateLimitResetCredits({ accessToken: key, chatgptAccountId: "acct", fetchImpl }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Error);
    assertNoKeyIn("reset-credits error message", testCase, (thrown as Error).message);
  });
});

describe("an upstream error body that echoes the access token is scrubbed before it reaches the client (codex-chatgpt provider)", () => {
  // The routes whose upstream error body the provider REBUILDS (it does not stream it through verbatim).
  const BODIES: Array<[string, (key: string) => string]> = [
    ["JSON error.message", (key) => JSON.stringify({ error: { message: `Incorrect key ${key}`, type: "invalid_request_error" } })],
    ["JSON top-level message", (key) => JSON.stringify({ message: `Incorrect key ${key}` })],
    ["JSON detail", (key) => JSON.stringify({ detail: `Incorrect key ${key}` })],
    ["plain text", (key) => `Incorrect key ${key}`],
  ];
  const ROUTES = ["/backend-api/codex/alpha/search", "/v1/responses/compact"] as const;
  it.each(ROUTES.flatMap((route) => BODIES.map(([label, makeBody]) => [`${route}: ${label}`, route, makeBody] as const)))("%s", async (_label, route, makeBody) => {
    const key = fabricateKey(48);
    const testCase = { label: "echoed access token", key, segments: [key], hostRejects: false };
    const store = new MemoryAccountStore();
    await store.create({
      provider: "codex",
      kind: "oauth",
      credentials: { accessToken: key, expiresAt: Date.now() + 60 * 60 * 1000, refreshToken: fabricateKey(40), accountId: "acct_test" },
    });
    const provider = createCodexChatGPTProvider({
      accounts: new StickyAccountPool(store),
      fetch: async () => new Response(makeBody(key), { status: 400, headers: { "content-type": "application/json" } }),
    });
    const response = await provider.handleRequest({
      request: new Request(`http://127.0.0.1:2021${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.6-sol", input: "hello" }),
      }),
      route,
      sessionKey: "session-echo",
      body: { model: "gpt-5.6-sol", input: "hello" },
      model: "gpt-5.6-sol",
    });
    assertNoKeyIn("client response", testCase, await response.text());
  });
});
