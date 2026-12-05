import { afterEach, describe, expect, it, vi } from "vitest";
import { createUsageRefreshErrorLogger } from "../src/usage-refresh-logging";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createUsageRefreshErrorLogger", () => {
  const event = {
    accountId: "acct_canary_1",
    provider: "codex-chatgpt" as const,
    message: "refresh rejected: stub upstream said no",
    status: 401,
  };

  it("B-W7-84: warns at the default (info) level naming the account, provider, and cause", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    createUsageRefreshErrorLogger("info")(event);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/usage refresh failed account=acct_canary_1 provider=codex-chatgpt/),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("refresh rejected: stub upstream said no"));
  });

  it("warns at the debug level (the previously-only-loud level keeps its contract)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    createUsageRefreshErrorLogger("debug")(event);

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stays quiet at the silent level", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    createUsageRefreshErrorLogger("silent")(event);

    expect(warn).not.toHaveBeenCalled();
  });

  it("treats an unset level as the default (loud), never as silent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    createUsageRefreshErrorLogger(undefined)(event);

    expect(warn).toHaveBeenCalledTimes(1);
  });
});
