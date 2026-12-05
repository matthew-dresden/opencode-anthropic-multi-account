import { execFileSync as defaultExecFileSync } from "node:child_process";
import bundledFingerprintData from "./fingerprint-data";

export const DEFAULT_CLI_VERSION = bundledFingerprintData.cc_version;
const CLI_VERSION_PATTERN = /(\d+\.\d+\.\d+)/;
const CLAUDE_VERSION_TIMEOUT_MS = 3_000;

type CliVersionProbe = typeof defaultExecFileSync;

let detectedVersion: string | null = null;
let cliVersionProbe: CliVersionProbe = defaultExecFileSync;

function parseCliVersion(output: string): string | null {
  return output.match(CLI_VERSION_PATTERN)?.[1] ?? null;
}

function probeCliVersion(): string {
  return cliVersionProbe("claude", ["--version"], {
    encoding: "utf8",
    timeout: CLAUDE_VERSION_TIMEOUT_MS,
  });
}

export function detectCliVersion(): string | null {
  if (detectedVersion !== null) {
    return detectedVersion;
  }

  const overriddenVersion = process.env.ANTHROPIC_CLI_VERSION;
  if (overriddenVersion) {
    detectedVersion = overriddenVersion;
    return detectedVersion;
  }

  try {
    const output = probeCliVersion();
    // B-W7-93: a failed or unparseable probe means the version is UNKNOWN -
    // it must never be labeled with the bundled fingerprint version, which
    // would pin a fingerprint to a CLI the machine does not run. Null is
    // the honest unknown; the drift/compat surfaces already classify it.
    detectedVersion = parseCliVersion(output);
  } catch {
    detectedVersion = null;
  }

  return detectedVersion;
}

export function resetDetectedVersionForTest(): void {
  detectedVersion = null;
}

export function setCliVersionDetectionOverridesForTest(probe: CliVersionProbe | null): void {
  cliVersionProbe = probe ?? defaultExecFileSync;
}
