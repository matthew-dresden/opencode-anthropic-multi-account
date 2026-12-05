import { afterAll, describe, test, expect, vi } from "vitest";
import type { ManagedAccount } from "../../src/shared/types";
import { createMockClient } from "../helpers";

const originalConfigModule = await import("../../src/shared/config");

const getConfigMock = vi.fn();

vi.doMock("../../src/shared/config", () => ({
  getConfig: getConfigMock,
}));

afterAll(() => {
  vi.doMock("../../src/shared/config", () => originalConfigModule);
});

const { debugLog, formatWaitTime, getAccountLabel, showToast } = await import("../../src/shared/utils");

function createAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    index: 0,
    uuid: "abcdef1234567890",
    refreshToken: "refresh-token",
    addedAt: Date.now(),
    lastUsed: Date.now(),
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    ...overrides,
  };
}

describe("utils", () => {
  test("formatWaitTime formats short and long durations", () => {
    expect(formatWaitTime(1)).toBe("1s");
    expect(formatWaitTime(61_000)).toBe("1m 1s");
    expect(formatWaitTime(3_600_000)).toBe("1h");
    expect(formatWaitTime(90_061_000)).toBe("1d 1h 1m");
  });

  test("getAccountLabel uses label, then email, then uuid, then index", () => {
    expect(getAccountLabel(createAccount({ label: "Primary" }))).toBe("Primary");
    expect(getAccountLabel(createAccount({ label: undefined, email: "user@example.com" }))).toBe("user@example.com");
    expect(getAccountLabel(createAccount({ label: undefined, email: undefined, uuid: "1234567890abcd" }))).toBe("Account (12345678)");
    expect(getAccountLabel(createAccount({ label: undefined, email: undefined, uuid: undefined, index: 2 }))).toBe("Account 3");
  });

  test("showToast does not call tui when quiet_mode is enabled", async () => {
    getConfigMock.mockReturnValue({ quiet_mode: true, debug: false });
    const client = createMockClient();
    const toastSpy = vi.spyOn(client.tui, "showToast");

    await showToast(client, "quiet", "info");

    expect(toastSpy).not.toHaveBeenCalled();
  });

  test("showToast calls tui when quiet_mode is disabled", async () => {
    getConfigMock.mockReturnValue({ quiet_mode: false, debug: false });
    const client = createMockClient();
    const toastSpy = vi.spyOn(client.tui, "showToast");

    await showToast(client, "hello", "success");

    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith({ body: { message: "hello", variant: "success" } });
  });

  test("showToast swallows tui errors", async () => {
    getConfigMock.mockReturnValue({ quiet_mode: false, debug: false });
    const client = createMockClient();
    client.tui.showToast = vi.fn(async () => {
      throw new Error("tui unavailable");
    });

    await expect(showToast(client, "hello", "warning")).resolves.toBeUndefined();
  });

  // B-W7-142: a toast DELIVERY failure is never invisible - quiet_mode
  // gates the toast, not the failure record naming the failure.
  test("a toast delivery failure surfaces on the app log channel", async () => {
    getConfigMock.mockReturnValue({ quiet_mode: false, debug: false });
    const client = createMockClient();
    client.tui.showToast = vi.fn(async () => {
      throw new Error("tui unavailable");
    });

    await showToast(client, "hello", "warning");

    expect(client.logs.length).toBe(1);
    expect(client.logs[0]?.level).toBe("error");
    expect(client.logs[0]?.message).toMatch(/toast delivery failed/i);
    expect(client.logs[0]?.message).toMatch(/tui unavailable/);
  });

  // B-W7-124: when the app-log sink itself rejects, the toast-failure
  // record must not vanish either - the same line re-emits to stderr.
  test("a rejecting app-log sink falls back to stderr for the toast-failure log", async () => {
    getConfigMock.mockReturnValue({ quiet_mode: false, debug: false });
    const client = createMockClient();
    client.tui.showToast = vi.fn(async () => {
      throw new Error("tui unavailable");
    });
    client.app.log = async () => {
      throw new Error("app log transport unavailable");
    };

    const stderrWrites: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: Uint8Array | string) => {
        stderrWrites.push(String(chunk));
        return true;
      });
    try {
      await showToast(client, "hello", "warning");

      expect(client.logs.length).toBe(0);
      expect(stderrWrites.length).toBe(1);
      expect(stderrWrites[0]).toContain("[anthropic-multi-account] error:");
      expect(stderrWrites[0]).toMatch(/toast delivery failed/i);
      expect(stderrWrites[0]).toMatch(/tui unavailable/);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  // B-W7-124: when the app-log sink itself rejects, a debug line must not
  // vanish - the same line re-emits to stderr.
  test("a rejecting app-log sink falls back to stderr for the debug log", async () => {
    getConfigMock.mockReturnValue({ quiet_mode: false, debug: true });
    const client = createMockClient();
    client.app.log = async () => {
      throw new Error("app log transport unavailable");
    };

    const stderrWrites: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: Uint8Array | string) => {
        stderrWrites.push(String(chunk));
        return true;
      });
    try {
      debugLog(client, "debug sink probe: rotation state checkpoint");

      await Promise.resolve();

      expect(client.logs.length).toBe(0);
      expect(stderrWrites.length).toBe(1);
      expect(stderrWrites[0]).toContain("[anthropic-multi-account] debug:");
      expect(stderrWrites[0]).toContain("debug sink probe: rotation state checkpoint");
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
