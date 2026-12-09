import { describe, expect, test } from "vitest";
import { buildRequestHeaders } from "../src/request-transform";
import { fetchCodexRateLimitResetCredits } from "../src/reset-credits";
import { fetchUsage } from "../src/usage";
import {
  assertNoKeyIn,
  fabricateKey,
  malformedKeyCases,
  serializeEverything,
} from "../../multi-account-core/tests/support/key-fixtures";

const CASES = malformedKeyCases();

describe("a malformed key never reaches an error or a tool result (codex-multi-account)", () => {
  test.each(CASES.map((c) => [c.label, c] as const))("fetchUsage returns a reason without any key text: %s", async (_label, testCase) => {
    const result = await fetchUsage(testCase.key, "account-id-1");
    expect(result.ok).toBe(false);
    assertNoKeyIn("fetchUsage result", testCase, JSON.stringify(result));
  });

  test.each(CASES.map((c) => [c.label, c] as const))("the request header builder fails with an error free of key text: %s", (_label, testCase) => {
    let thrown: unknown;
    try {
      buildRequestHeaders("https://chatgpt.com/backend-api/codex/responses", {}, testCase.key, "account-id-1");
    } catch (error) {
      thrown = error;
    }
    expect(thrown, "a malformed key must fail loudly, never produce headers").toBeDefined();
    assertNoKeyIn("buildRequestHeaders error", testCase, serializeEverything(thrown));
  });
});

describe("an upstream error body that echoes a well-formed key is scrubbed before it surfaces (codex-multi-account)", () => {
  test("the reset-credits failure message and its serialization carry no key text", async () => {
    const key = fabricateKey(48);
    const testCase = { label: "echoed well-formed key", key, segments: [key], hostRejects: false };
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }), { status: 401 })) as unknown as typeof fetch;

    const thrown = await fetchCodexRateLimitResetCredits({ accessToken: key, chatgptAccountId: "acct", fetchImpl }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Incorrect API key provided");
    assertNoKeyIn("reset-credits error", testCase, (thrown as Error).message);
  });
});
