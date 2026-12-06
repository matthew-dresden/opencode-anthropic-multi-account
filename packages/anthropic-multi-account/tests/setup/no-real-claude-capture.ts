import { beforeEach } from "vitest";

// B-W7-151: plugin initialisation fires a fire-and-forget live fingerprint
// refresh, and a developer machine usually has a real `claude` installed, so
// every plugin-loading unit test used to spawn the real binary and abandon the
// capture when the test ended. Unit tests never need a real capture: the
// no-binary seam makes the refresh a no-op. Tests that exercise capture itself
// (tests/claude-code/fingerprint/capture.test.ts) reset or replace the seam
// with their own fake binary.
//
// The capture module is imported lazily, inside the hook: it pulls in the
// whole core package, and importing it while the setup file loads would cache
// modules (e.g. ui/select) before a test file's own vi.doMock registrations.
beforeEach(async () => {
  const { setFingerprintCaptureTestOverridesForTest } = await import(
    "../../src/claude-code/fingerprint/capture"
  );
  setFingerprintCaptureTestOverridesForTest({ findClaudeBinary: () => null });
});
