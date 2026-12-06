import { createFakeChild, disposeFakeChild, type FakeChild, type FakeChildMode } from "./fake-child-tree";

export type FakeClaudeMode = FakeChildMode;

export type FakeClaude = FakeChild;

/**
 * A fake claude CLI for the capture sites: the generic fake child (helpers/fake-child-tree)
 * pointed at by KYOLI_CLAUDE_CODE_PATH, failing with claude's typed stderr in exit-error mode.
 */
export async function createFakeClaude(mode: FakeClaudeMode): Promise<FakeClaude> {
  const fake = await createFakeChild({
    dirPrefix: "kyoli-fake-claude-",
    fileName: "fake-claude.js",
    // Not executable: the claude version probe must keep failing fast on it (EACCES) instead of running the hang modes.
    executable: false,
    runs: [{ mode, stderr: mode === "exit-error" ? "simulated claude failure\n" : undefined }],
  });
  return { ...fake, env: { ...fake.env, KYOLI_CLAUDE_CODE_PATH: fake.binaryPath } };
}

export const disposeFakeClaude = disposeFakeChild;
