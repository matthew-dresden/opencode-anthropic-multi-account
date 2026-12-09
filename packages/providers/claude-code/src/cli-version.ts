import { execFileSync as defaultExecFileSync } from "node:child_process";
import bundledFingerprintData from "./fingerprint-data";
import { errorMessage } from "opencode-multi-account-core";

export const DEFAULT_CLI_VERSION = bundledFingerprintData.cc_version;
const CLI_VERSION_PATTERN = /(\d+\.\d+\.\d+)/;
const CLAUDE_VERSION_TIMEOUT_MS = 3_000;

// Type-only change: the probe is invoked exactly once (probeCliVersion below) with this
// fixed call shape, so the hook is typed as that minimal signature instead of
// typeof execFileSync. This lets test fakes be plain () => string functions.
// Runtime behavior is unchanged.
type CliVersionProbe = (
  file: string,
  args: readonly string[],
  options: { encoding: "utf8"; timeout: number },
) => string;

let detectedVersion: string | null = null;
let cliVersionProbe: CliVersionProbe = defaultExecFileSync;
let lastProbeFailure: ClaudeCliVersionProbeError | null = null;

// B-W7-93: a failed `claude --version` probe used to silently relabel every
// fingerprint with the bundled version, indistinguishable from a real reading
// of the installed CLI. The bundled fallback contract is retained (callers
// pin it), but the failure is now recorded as a typed error that names the
// probe, the cause class, and the consequence - surfacing through
// cliVersionProbeFailure() and the drift/compat messages that consume it.
export class ClaudeCliVersionProbeError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.name = "ClaudeCliVersionProbeError";
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function cliVersionProbeFailure(): ClaudeCliVersionProbeError | null {
  return lastProbeFailure;
}

function describeProbeCause(cause: unknown): string {
  const code = typeof (cause as NodeJS.ErrnoException | null)?.code === "string"
    ? ` (${(cause as NodeJS.ErrnoException).code})`
    : "";
  const message = errorMessage(cause);
  return `${message}${code}`;
}

function recordProbeFailure(failure: ClaudeCliVersionProbeError): void {
  lastProbeFailure = failure;
}

function parseCliVersion(output: string): string | null {
  return output.match(CLI_VERSION_PATTERN)?.[1] ?? null;
}

function probeCliVersion(): string {
  return cliVersionProbe("claude", ["--version"], {
    encoding: "utf8",
    timeout: CLAUDE_VERSION_TIMEOUT_MS,
  });
}

export function detectCliVersion(): string {
  if (detectedVersion !== null) {
    return detectedVersion;
  }

  const overriddenVersion = process.env.ANTHROPIC_CLI_VERSION;
  if (overriddenVersion) {
    lastProbeFailure = null;
    detectedVersion = overriddenVersion;
    return detectedVersion;
  }

  try {
    const output = probeCliVersion();
    detectedVersion = parseCliVersion(output) ?? DEFAULT_CLI_VERSION;
    if (detectedVersion === DEFAULT_CLI_VERSION && parseCliVersion(output) === null) {
      recordProbeFailure(new ClaudeCliVersionProbeError(
        `the claude --version probe produced no strict semver (output: ${JSON.stringify(output.slice(0, 200))}) - fingerprints are labeled with the bundled version ${DEFAULT_CLI_VERSION} until claude reports a parseable version; verify the claude installation on PATH`,
      ));
    } else {
      lastProbeFailure = null;
    }
  } catch (cause) {
    recordProbeFailure(new ClaudeCliVersionProbeError(
      `the claude --version probe failed: ${describeProbeCause(cause)} - fingerprints are labeled with the bundled version ${DEFAULT_CLI_VERSION} until the installed version can be read; verify the claude installation on PATH`,
      { cause },
    ));
    detectedVersion = DEFAULT_CLI_VERSION;
  }

  return detectedVersion;
}

export function resetDetectedVersionForTest(): void {
  detectedVersion = null;
  lastProbeFailure = null;
}

export function setCliVersionDetectionOverridesForTest(probe: CliVersionProbe | null): void {
  cliVersionProbe = probe ?? defaultExecFileSync;
}
