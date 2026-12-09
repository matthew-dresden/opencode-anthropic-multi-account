import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AccountStore } from "../src/accounts/store";
import { AccountRuntimeFactory } from "../src/runtime/factory";
import { ACCOUNTS_FILENAME } from "../src/shared/constants";
import { loadConfig, resetConfigCache } from "../src/shared/config";
import { deliverLogWithStderrFallback } from "../src/shared/log-delivery";
import { debugLog } from "../src/shared/utils";
import { fetchProfile, fetchUsage } from "../src/usage";
import {
  resetHeartbeatForTest,
  startHeartbeat,
} from "../src/session-heartbeat";
import {
  assertNoKeyIn,
  enterProcess,
  fabricateKey,
  malformedKeyCases,
  nestedCauseError,
  nodeHeaderError,
  serializeEverything,
} from "../../multi-account-core/tests/support/key-fixtures";
import { createMockClient, setupTestEnv } from "./helpers";

const CASES = malformedKeyCases();

afterEach(() => {
  resetHeartbeatForTest();
  vi.restoreAllMocks();
});

describe("in these cases a malformed key is absent from the errors, log fields and tool results (anthropic-multi-account)", () => {
  test.each(CASES.map((c) => [c.label, c] as const))("the Node host really echoes the key in its header error (positive control): %s", (_label, testCase) => {
    const hostError = nodeHeaderError(`Bearer ${testCase.key}`);
    expect(hostError.message).toContain(testCase.segments[0]!.slice(0, 16));
  });

  test.each(CASES.map((c) => [c.label, c] as const))("fetchUsage returns a reason with no key text: %s", async (_label, testCase) => {
    const result = await fetchUsage(testCase.key);
    expect(result.ok).toBe(false);
    assertNoKeyIn("fetchUsage result", testCase, JSON.stringify(result));
  });

  test.each(CASES.map((c) => [c.label, c] as const))("fetchProfile returns a reason with no key text: %s", async (_label, testCase) => {
    const result = await fetchProfile(testCase.key);
    expect(result.ok).toBe(false);
    assertNoKeyIn("fetchProfile result", testCase, JSON.stringify(result));
  });

  test.each(CASES.map((c) => [c.label, c] as const))("the session heartbeat's persistent-failure report carries no key text: %s", async (_label, testCase) => {
    const reported: string[] = [];
    const delivered = new Promise<void>((resolve) => {
      const client = createMockClient();
      client.app.log = async (params) => {
        reported.push(JSON.stringify(params));
        resolve();
      };
      startHeartbeat({ sessionId: "s1", deviceId: "d1", accessToken: testCase.key, intervalMs: 1, client });
    });
    await delivered;
    resetHeartbeatForTest();
    assertNoKeyIn("heartbeat log", testCase, reported.join("\n"));
  });

  test("debugLog scrubs an error with the key in a 3-deep cause chain, its stack and its JSON form", async () => {
    const env = await setupTestEnv();
    await fs.writeFile(join(env.dir, "claude-multiauth.json"), JSON.stringify({ debug: true }), "utf-8");
    resetConfigCache();
    await loadConfig();
    try {
      for (const testCase of CASES) {
        enterProcess(testCase);
        const client = createMockClient();
        const logged: string[] = [];
        client.app.log = async (params) => {
          logged.push(JSON.stringify(params));
        };
        const error = nestedCauseError(testCase.key);
        debugLog(client, "upstream failed", {
          error,
          stack: error.stack,
          json: JSON.stringify(error, Object.getOwnPropertyNames(error)),
          chain: serializeEverything(error),
        });
        await Promise.resolve();
        expect(logged.length, `debug log delivered for ${testCase.label}`).toBe(1);
        assertNoKeyIn("debugLog", testCase, logged.join("\n"));
      }
    } finally {
      resetConfigCache();
      await env.cleanup();
    }
  });
});

describe("in these cases a malformed stored key makes the runtime fail with an error and log lines that carry no key text (anthropic-multi-account)", () => {
  let cleanup: () => Promise<void>;
  let dir: string;

  beforeEach(async () => {
    const env = await setupTestEnv();
    cleanup = env.cleanup;
    dir = env.dir;
  });

  afterEach(async () => {
    await cleanup();
  });

  test.each(CASES.map((c) => [c.label, c] as const))("the runtime fails with an error free of key text: %s", async (_label, testCase) => {
    await fs.writeFile(
      join(dir, ACCOUNTS_FILENAME),
      JSON.stringify({
        version: 1,
        accounts: [
          { uuid: "acct-ok", refreshToken: "refresh-token-ok-0001", accessToken: "access-token-ok-0001", expiresAt: Date.now() + 3_600_000, addedAt: 1, lastUsed: 1, enabled: true },
          { uuid: "acct-bad", refreshToken: "refresh-token-bad-0002", accessToken: testCase.key, expiresAt: Date.now() + 3_600_000, addedAt: 2, lastUsed: 2, enabled: true },
        ],
      }),
    );
    const client = createMockClient();
    const logged: string[] = [];
    client.app.log = async (params) => {
      logged.push(JSON.stringify(params));
    };

    let thrown: unknown;
    try {
      const factory = new AccountRuntimeFactory(new AccountStore(), client);
      const runtime = await factory.getRuntime("acct-bad");
      await runtime.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown, "a malformed key must fail loudly, never succeed").toBeDefined();
    assertNoKeyIn("thrown error", testCase, serializeEverything(thrown));
    assertNoKeyIn("client log", testCase, logged.join("\n"));
  });
});

describe("the stderr fallback of the log delivery carries no key text (anthropic-multi-account)", () => {
  test("a rejected log sink re-emits the message to stderr scrubbed", async () => {
    const key = fabricateKey(48);
    const testCase = { label: "echoed key", key, segments: [key], hostRejects: false };
    enterProcess(testCase);
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const client = createMockClient();
    client.app.log = async () => {
      throw new Error("log sink down");
    };
    await deliverLogWithStderrFallback(client, { level: "error", message: `upstream said ${key}`, extra: { key } });
    expect(writes.join("")).toContain("upstream said");
    assertNoKeyIn("stderr fallback", testCase, writes.join(""));
  });
});
