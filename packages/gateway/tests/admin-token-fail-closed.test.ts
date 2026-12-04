import { describe, expect, it } from "vitest";
import { MemoryAccountStore } from "@kyoli-gam/core";
import { createGateway } from "../src";

describe("B-W7-11: an unset admin token disables the admin API, never opens it", () => {
  it("a GET against /admin/* without a configured admin token fails typed with the remediation", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      // No adminToken configured: pre-fix this returned the account list.
    });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/admin/accounts"));
    expect(response.status).toBe(503);
    const body = await response.json() as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe("admin_token_not_configured");
    expect(body.error?.message).toMatch(/KYOLI_ADMIN_TOKEN/i);
    expect(body.error?.message).toMatch(/disabled/i);
  });

  it("a mutating POST against /admin/* without a configured admin token never executes", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/admin/sticky-sessions/clear", {
      method: "POST",
    }));
    expect(response.status).toBe(503);
    const body = await response.json() as { error?: { type?: string } };
    expect(body.error?.type).toBe("admin_token_not_configured");
  });

  it("a configured admin token still rejects a wrong token (the guard is unchanged)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/admin/accounts"));
    expect(response.status).toBe(401);
  });

  it("a configured admin token still admits the correct bearer token (the guard is unchanged)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "admin-secret",
    });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/admin/accounts", {
      headers: { authorization: "Bearer admin-secret" },
    }));
    expect(response.status).toBe(200);
  });
});
