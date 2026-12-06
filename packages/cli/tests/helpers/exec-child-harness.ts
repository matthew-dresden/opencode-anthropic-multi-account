import { expect } from "vitest";
import {
  createFakeChild,
  disposeFakeChild,
  FAKE_CHILD_ENV_KEYS,
  type FakeChild,
  type FakeChildRun,
} from "../../../providers/claude-code/tests/helpers/fake-child-tree";
import { isAlive, waitForChildTreePids, waitForPidGone } from "../../../providers/claude-code/tests/helpers/process-liveness";

// The generic fake child and the zombie-aware liveness pollers live with the
// claude-code capture tests (PR #102); the cli tests import them rather than
// copy them. This harness only adds the cli-side install/restore + assertion.

export function readTimeoutMs(envName: string, defaultMs: number): number {
  const raw = process.env[envName];
  if (raw === undefined) return defaultMs;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${envName}="${raw}" is not a non-negative integer number of milliseconds`);
  }
  return parsed;
}

/** Installs fake children into process.env (the cli spawns inherit it) and restores everything afterwards. */
export interface FakeChildHarness {
  begin(): void;
  install(runs: FakeChildRun[]): Promise<FakeChild>;
  end(): Promise<void>;
}

export function createFakeChildHarness(): FakeChildHarness {
  let saved: Record<string, string | undefined> = {};
  let fakes: FakeChild[] = [];
  return {
    begin() {
      saved = Object.fromEntries(FAKE_CHILD_ENV_KEYS.map((key) => [key, process.env[key]]));
      fakes = [];
    },
    async install(runs) {
      const fake = await createFakeChild({ runs, dirPrefix: "kyoli-fake-exec-child-", fileName: "fake-exec-child.js", executable: true });
      fakes.push(fake);
      Object.assign(process.env, fake.env);
      return fake;
    },
    async end() {
      for (const key of FAKE_CHILD_ENV_KEYS) {
        const previous = saved[key];
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
      await Promise.all(fakes.splice(0).map(disposeFakeChild));
    },
  };
}

/**
 * The fake's Nth invocation: its child must not be running at the instant the
 * call settled (a call that rejects on timeout without waiting for the child to
 * exit fails this), and its SIGTERM-ignoring grandchild must be gone (polled:
 * an orphan's death can lag on a loaded host).
 */
export async function expectInvocationTreeGone(fake: FakeChild, run = 1): Promise<void> {
  const pids = await waitForChildTreePids(fake.dir, run);
  const childRunningAtSettle = isAlive(pids.child);
  await waitForPidGone(pids.grandchild, `the grandchild of fake invocation ${run}`);
  expect(childRunningAtSettle, `the child of fake invocation ${run} (pid ${pids.child}) was still running when the call settled`).toBe(false);
}
