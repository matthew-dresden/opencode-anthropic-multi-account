// AzDO 3153: the gateway's bearer-secret comparisons must be timing-safe.
//
// Three layers:
// 1. A source scan pinning that gateway/src/index.ts never compares a bearer
//    secret to a token with plain string equality (the timing oracle): the
//    comparisons must route through the timing-safe helper.
// 2. Unit tests on the helper itself: equal digests match, a same-length
//    wrong secret is rejected, a length mismatch refuses without throwing,
//    and a missing or empty secret refuses closed.
// 3. Behavioral tests on the two comparison sites (the runner credential
//    endpoint and the admin guard): a same-length wrong token is rejected,
//    a missing or empty token is rejected, and the correct token is still
//    admitted.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryAccountStore } from "@kyoli-gam/core";
import { createGateway } from "../src";
import { timingSafeSecretsMatch } from "../src/timing-safe";

describe("AzDO 3153: bearer-secret comparisons are timing-safe", () => {
  it("gateway/src/index.ts routes every bearer-secret comparison through the timing-safe helper", () => {
    const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const patterns: Array<[RegExp, string]> = [
      [/headers\.get\("authorization"\)\s*[!=]==/, "a plain comparison against the authorization header"],
      [/[!=]==\s*adminToken/, "a plain comparison against the admin token"],
      [/[!=]==\s*`Bearer/, "a plain comparison against a Bearer template literal"],
    ];
    const hits: string[] = [];
    for (const [pattern, label] of patterns) {
      const match = source.match(pattern);
      if (match) hits.push(`${label} (${pattern}): ${match[0]}`);
    }
    expect(hits).toEqual([]);
  });

  it("the timing-safe helper matches equal secrets", () => {
    expect(timingSafeSecretsMatch("same-secret", "same-secret")).toBe(true);
    expect(timingSafeSecretsMatch(`Bearer ${"t".repeat(32)}`, `Bearer ${"t".repeat(32)}`)).toBe(true);
  });

  it("a same-length wrong secret is rejected", () => {
    expect(timingSafeSecretsMatch("a".repeat(32), "b".repeat(32))).toBe(false);
  });

  it("a length mismatch refuses without throwing", () => {
    expect(() => timingSafeSecretsMatch("short", "a-much-longer-secret-value")).not.toThrow();
    expect(timingSafeSecretsMatch("short", "a-much-longer-secret-value")).toBe(false);
  });

  it("a missing or empty secret refuses closed", () => {
    expect(timingSafeSecretsMatch(undefined, "secret")).toBe(false);
    expect(timingSafeSecretsMatch("secret", undefined)).toBe(false);
    expect(timingSafeSecretsMatch(null, "secret")).toBe(false);
    expect(timingSafeSecretsMatch("", "secret")).toBe(false);
    expect(timingSafeSecretsMatch("secret", "")).toBe(false);
    expect(timingSafeSecretsMatch(undefined, undefined)).toBe(false);
  });
});

describe("AzDO 3153: the runner credential endpoint stays behaviorally identical", () => {
  it("a same-length wrong runner token is rejected with 401", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      runnerToken: "runner-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/internal/runner/claude-credential", {
        method: "POST",
        headers: { authorization: "Bearer runnex-secret" },
      }),
    );
    expect(response.status).toBe(401);
  });

  it("a missing runner token is rejected with 401", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      runnerToken: "runner-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/internal/runner/claude-credential", { method: "POST" }),
    );
    expect(response.status).toBe(401);
  });

  it("an empty runner bearer value is rejected with 401", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      runnerToken: "runner-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/internal/runner/claude-credential", {
        method: "POST",
        headers: { authorization: "Bearer " },
      }),
    );
    expect(response.status).toBe(401);
  });
});

describe("AzDO 3153: the admin guard stays behaviorally identical", () => {
  it("a same-length wrong admin bearer token is rejected with 401", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/admin/accounts", {
        headers: { authorization: "Bearer admio-secret" },
      }),
    );
    expect(response.status).toBe(401);
  });

  it("a same-length wrong x-kyoli-admin-token header is rejected with 401", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/admin/accounts", {
        headers: { "x-kyoli-admin-token": "admio-secret" },
      }),
    );
    expect(response.status).toBe(401);
  });

  it("a missing admin token is rejected with 401", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });
    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/admin/accounts"));
    expect(response.status).toBe(401);
  });

  it("an empty admin bearer value is rejected with 401", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/admin/accounts", {
        headers: { authorization: "Bearer " },
      }),
    );
    expect(response.status).toBe(401);
  });

  it("the correct admin bearer token is still admitted", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/admin/accounts", {
        headers: { authorization: "Bearer admin-secret" },
      }),
    );
    expect(response.status).toBe(200);
  });

  it("the correct x-kyoli-admin-token header is still admitted", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });
    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/admin/accounts", {
        headers: { "x-kyoli-admin-token": "admin-secret" },
      }),
    );
    expect(response.status).toBe(200);
  });
});
