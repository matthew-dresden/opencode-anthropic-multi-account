import { afterEach, describe, expect, test, vi } from "vitest";
import { openBrowser } from "../src/auth-handler";

describe("B-W7-30: a browser-spawn failure surfaces loud with the manual-open remediation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a failed browser spawn logs the command, the cause, and the OAuth URL", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // xdg-open does not exist on this macOS host - the spawn fails through
    // the exact production path (the real execFile).
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      openBrowser("https://claude.ai/oauth/authorize?test=1");
      // execFile's error callback is asynchronous; let it land.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }

    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toMatch(/failed to open the browser/i);
    expect(logged).toMatch(/xdg-open/);
    expect(logged).toMatch(/claude\.ai\/oauth\/authorize/);
  });
});
