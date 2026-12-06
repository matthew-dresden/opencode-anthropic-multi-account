import { afterEach, describe, expect, test, vi } from "vitest";
import { createStderrClient, resolveV241Client } from "../../src/v241/client";
import { HostContractError } from "../../src/v241/errors";
import { createMockClient, createV241Ctx } from "../helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

function captureStderr(): () => string {
  const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return () => write.mock.calls.map((call) => String(call[0])).join("");
}

describe("createStderrClient: no channel is a silent no-op", () => {
  test("app.log writes the level and message to stderr", async () => {
    const written = captureStderr();
    await createStderrClient().app.log({ body: { service: "s", level: "error", message: "boom" } });
    expect(written()).toContain("error: boom");
  });

  test("tui.showToast writes the variant and message to stderr", async () => {
    const written = captureStderr();
    await createStderrClient().tui.showToast({ body: { message: "heads up", variant: "warning" } });
    expect(written()).toContain("warning: heads up");
  });

  test("auth.set names the undelivered sync without writing any credential value", async () => {
    const written = captureStderr();
    await createStderrClient().auth.set({
      path: { id: "anthropic" },
      body: { type: "oauth", refresh: "secret-refresh", access: "secret-access", expires: 1 },
    });
    expect(written()).toContain('credential sync for "anthropic" was not delivered');
    expect(written()).not.toContain("secret-refresh");
    expect(written()).not.toContain("secret-access");
  });
});

describe("resolveV241Client", () => {
  test("returns the host client when the ctx exposes one", () => {
    const client = createMockClient();
    expect(resolveV241Client(createV241Ctx({ client }).ctx)).toBe(client);
  });

  test("returns a stderr-backed client when the ctx exposes none", async () => {
    const written = captureStderr();
    const client = resolveV241Client(createV241Ctx().ctx);
    await client.app.log({ body: { service: "s", level: "warn", message: "visible" } });
    expect(written()).toContain("warn: visible");
  });

  test.each([
    ["app.log", { auth: { set: async () => {} }, tui: { showToast: async () => {} }, app: {} }],
    ["auth.set", { auth: {}, tui: { showToast: async () => {} }, app: { log: async () => {} } }],
    ["tui.showToast", { auth: { set: async () => {} }, app: { log: async () => {} } }],
    ["app.log (client is not an object)", "client"],
  ])("rejects a ctx.client lacking %s with HostContractError", (_label, client) => {
    const { ctx } = createV241Ctx({ client: client as never });
    expect(() => resolveV241Client(ctx)).toThrow(HostContractError);
  });
});
