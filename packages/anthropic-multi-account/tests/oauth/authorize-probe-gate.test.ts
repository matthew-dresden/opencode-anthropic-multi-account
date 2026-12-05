import { describe, expect, test, vi } from "vitest";
import { buildAuthorizeProbePayload } from "../../scripts/_authorize-probe-contract.mjs";
import { readAuthorizeResponseBody } from "../../scripts/_authorize-probe-read.mjs";
import { runHeadlessAuthorizeProbe } from "../../scripts/_authorize-probe-headless-run.mjs";

describe("B-W7-17: the OAuth-drift gate is never green on inconclusive or broken probe infrastructure", () => {
  test("an inconclusive/inconclusive pair fails the gate (drifted true)", () => {
    const payload = buildAuthorizeProbePayload({
      baseVerdict: "inconclusive",
      expandedVerdict: "inconclusive",
    });
    expect(payload.drifted).toBe(true);
    expect(payload.message).toMatch(/inconclusive/i);
  });

  test("an inconclusive/accepted pair fails the gate (drifted true)", () => {
    const payload = buildAuthorizeProbePayload({
      baseVerdict: "inconclusive",
      expandedVerdict: "accepted",
    });
    expect(payload.drifted).toBe(true);
  });

  test("an inconclusive/rejected pair fails the gate (drifted true)", () => {
    const payload = buildAuthorizeProbePayload({
      baseVerdict: "inconclusive",
      expandedVerdict: "rejected",
    });
    expect(payload.drifted).toBe(true);
  });

  test("the expected policy verdict stays not-drifted (the guard)", () => {
    const payload = buildAuthorizeProbePayload({
      baseVerdict: "accepted",
      expandedVerdict: "rejected",
    });
    expect(payload.drifted).toBe(false);
    expect(payload.message).toMatch(/matches expected policy/);
  });

  test("a Chromium launch failure produces no report and a non-zero exit (never a green verdict)", async () => {
    const result = await runHeadlessAuthorizeProbe({
      launchChromium: async () => {
        throw new Error("browser executable not found");
      },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.exitCode).toBe(3);
    expect(result.report).toBeNull();
    expect(result.error).toMatch(/launch failed/i);
  });

  test("a probe navigation failure produces no report and a non-zero exit", async () => {
    const fakeBrowser = {
      newContext: async () => {
        throw new Error("navigation failed: net::ERR_CONNECTION_REFUSED");
      },
      close: async () => {},
    };
    const result = await runHeadlessAuthorizeProbe({ launchChromium: async () => fakeBrowser });
    expect(result.exitCode).not.toBe(0);
    expect(result.exitCode).toBe(3);
    expect(result.report).toBeNull();
    expect(result.error).toMatch(/probe failed|navigation failed/i);
  });
});

describe("B-W7-128: a failed response body read degrades visibly - the empty-body fallback is never silent", () => {
  test("a failed response read warns typed on stderr and returns an empty body", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = {
      text: async () => {
        throw new Error("body stream aborted");
      },
    } as unknown as Response;
    try {
      await expect(readAuthorizeResponseBody(failing)).resolves.toBe("");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/response body read failed/i));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/body stream aborted/));
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("a readable response body passes through with no warn (no over-tightening)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const readable = { text: async () => "Invalid request format" } as unknown as Response;
    try {
      await expect(readAuthorizeResponseBody(readable)).resolves.toBe("Invalid request format");
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("a body read failure inside the headless probe warns typed and the gate still fails loud", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fakeResponse = {
      status: () => 200,
      headers: () => ({}),
      text: async () => {
        throw new Error("body stream aborted");
      },
    };
    const fakePage = {
      on: () => {},
      goto: async () => fakeResponse,
    };
    const fakeBrowser = {
      newContext: async () => ({ newPage: async () => fakePage, close: async () => {} }),
      close: async () => {},
    };
    try {
      const result = await runHeadlessAuthorizeProbe({ launchChromium: async () => fakeBrowser });

      // The read failure degraded the evidence to an empty body, so the
      // verdict is inconclusive - and the gate is still NOT green.
      expect(result.exitCode).toBe(1);
      expect(result.report?.baseVerdict).toBe("inconclusive");
      expect(result.report?.drifted).toBe(true);

      // ... and the evidence degradation is visible at the source.
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/response body read failed/i));
    } finally {
      warnSpy.mockRestore();
    }
  });
});
