import { describe, expect, test } from "vitest";
import { buildAuthorizeProbePayload } from "../../scripts/_authorize-probe-contract.mjs";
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
