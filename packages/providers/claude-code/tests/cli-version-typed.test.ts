import { afterEach, describe, expect, it } from "vitest";
import {
  ClaudeCliVersionProbeError,
  cliVersionProbeFailure,
  detectCliVersion,
  DEFAULT_CLI_VERSION,
  resetDetectedVersionForTest,
  setCliVersionDetectionOverridesForTest,
} from "../src/cli-version";
import { detectDrift, checkCCCompat } from "../src/fingerprint-capture";
import type { TemplateData } from "../src/fingerprint-capture";
import bundledFingerprintData from "../src/fingerprint-data";

function makeTemplate(ccVersion: string | undefined): TemplateData {
  const bundled = bundledFingerprintData as unknown as TemplateData;
  return {
    ...bundled,
    cc_version: ccVersion,
  };
}

describe("B-W7-93: a failed claude --version probe is recorded typed - the bundled fallback is never an unexplained label", () => {
  it("a probe that throws keeps the pinned bundled fallback but records a typed probe failure naming the cause", () => {
    resetDetectedVersionForTest();
    setCliVersionDetectionOverridesForTest(() => {
      throw new Error("probe exploded");
    });

    expect(detectCliVersion()).toBe(DEFAULT_CLI_VERSION);

    const failure = cliVersionProbeFailure();
    expect(failure).toBeInstanceOf(ClaudeCliVersionProbeError);
    expect(failure?.name).toBe("ClaudeCliVersionProbeError");
    expect(failure?.message).toContain("claude --version");
    expect(failure?.message).toContain("probe exploded");
    expect((failure as unknown as { cause?: unknown }).cause).toBeDefined();
  });

  it("a probe whose output carries no strict semver records the unparseable-output probe failure", () => {
    resetDetectedVersionForTest();
    setCliVersionDetectionOverridesForTest(() => "claude dev-build-unknown");

    expect(detectCliVersion()).toBe(DEFAULT_CLI_VERSION);

    const failure = cliVersionProbeFailure();
    expect(failure).toBeInstanceOf(ClaudeCliVersionProbeError);
    expect(failure?.message).toContain("no strict semver");
  });

  it("a successful probe clears the recorded failure (the typed signal tracks the last probe)", () => {
    resetDetectedVersionForTest();
    setCliVersionDetectionOverridesForTest(() => "claude v2.3.5\n");

    expect(detectCliVersion()).toBe("2.3.5");
    expect(cliVersionProbeFailure()).toBeNull();
  });
});

afterEach(async () => {
  resetDetectedVersionForTest();
  setCliVersionDetectionOverridesForTest(null);
});

describe("B-W7-97: a drift-check probe failure reports unknown - never a silently verified current", () => {
  it("detectDrift marks the probe failure instead of claiming drifted:false, naming the probe reason", () => {
    resetDetectedVersionForTest();
    setCliVersionDetectionOverridesForTest(() => {
      throw new Error("probe exploded");
    });

    const drift = detectDrift(makeTemplate("2.1.90"));

    expect(drift.drifted).toBe(false);
    expect(drift.installedVersion).toBeNull();
    expect(drift.probeFailed).toBe(true);
    expect(drift.message).toContain("unknown");
    expect(drift.message).toContain("probe exploded");
  });

  it("the drift invariants on healthy probes are unchanged (drifted/no-drift keep their shape without the flag)", () => {
    resetDetectedVersionForTest();
    setCliVersionDetectionOverridesForTest(() => "claude v2.1.90\n");

    const drifted = detectDrift(makeTemplate("2.1.80"), "2.1.90");
    expect(drifted.drifted).toBe(true);
    expect(drifted.probeFailed).toBeUndefined();
    expect(drifted.message).toBe("cache v2.1.80 != installed v2.1.90");

    const current = detectDrift(makeTemplate("2.1.80"), "2.1.80");
    expect(current.drifted).toBe(false);
    expect(current.probeFailed).toBeUndefined();
  });

  it("checkCCCompat keeps its unknown status and enriches the message with the probe reason", () => {
    resetDetectedVersionForTest();
    setCliVersionDetectionOverridesForTest(() => {
      throw new Error("probe exploded");
    });

    const compat = checkCCCompat();
    expect(compat.status).toBe("unknown");
    expect(compat.installedVersion).toBeNull();
    expect(compat.message).toContain("probe exploded");
  });
});
