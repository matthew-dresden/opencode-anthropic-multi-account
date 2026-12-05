import { vi } from "vitest";
import bundledFingerprintData from "../../src/fingerprint-data";

type FingerprintOverride = Record<string, unknown> | null;

let active = false;

function restore(): void {
  if (active) {
    vi.doUnmock("../../src/fingerprint-data");
    active = false;
  }
}

/**
 * Loads `importer` against a patched bundled fingerprint (module-registry
 * reset + vi.doMock), then restores the real module. `null` as the override
 * just restores. Only dynamic imports made through `importer` observe the
 * patch; statically imported modules in the calling test file are untouched.
 */
export async function resetModulesBundledFingerprint<T>(
  overrides: FingerprintOverride,
  importer?: () => Promise<T>,
): Promise<T | undefined> {
  restore();
  vi.resetModules();
  if (overrides === null) {
    return undefined;
  }

  const patched = {
    ...(bundledFingerprintData as unknown as Record<string, unknown>),
    ...overrides,
  };
  vi.doMock("../../src/fingerprint-data", () => ({
    default: patched,
    claudeCodeFingerprintData: patched,
  }));
  active = true;
  try {
    return await importer?.();
  } finally {
    restore();
    vi.resetModules();
  }
}
