// AzDO 3155: a registry-saturated event must not be able to crash the
// process when stderr is a closed pipe.
//
// The emitSaturated path wraps listener calls in try/catch, which covers
// synchronous throws only. With no listener installed the event is written
// to stderr; when stderr is a closed pipe the EPIPE failure is emitted
// asynchronously as an 'error' event on the stream, and with no handler the
// process exits 1 (the estate judge probe). Redaction must never break the
// credential path, so the emit must be fail-safe.
//
// Three layers:
// 1. An in-process test with a stream that emits EPIPE asynchronously on
//    write (the exact failure mechanism): the process must survive.
// 2. A stream that is not writable: the write must be dropped, never
//    attempted.
// 3. A real child process with a closed stderr pipe (full fidelity with the
//    judge probe): the child must exit 0.
//
// The saturation event is emitted once per episode (on the transition into
// saturation), so each in-process test installs its stderr replacement
// FIRST and then drives a fresh saturation episode; the previous episode's
// owner is released first so the transition can fire again.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { releaseSecrets, reconcileSecrets } from "../src/redact";

const owners: string[] = [];
afterAll(() => {
  for (const owner of owners) releaseSecrets(owner);
});

function saturateRegistry(owner: string): void {
  owners.push(owner);
  const values = Array.from({ length: 4_100 }, (_, i) => `epipe-test-${owner}-${i}-${"y".repeat(32)}`);
  reconcileSecrets(owner, values); // > MAX_REGISTRY_ENTRIES (4096): saturates
}

// A stream that behaves like a closed pipe: write() accepts the chunk and
// the failure arrives asynchronously as an 'error' event with code EPIPE.
class ClosedPipeStderr extends EventEmitter {
  writable = true;
  destroyed = false;
  write(_chunk: string): boolean {
    queueMicrotask(() => {
      const error = new Error("write EPIPE");
      (error as NodeJS.ErrnoException).code = "EPIPE";
      this.emit("error", error);
    });
    return false;
  }
}

function setProcessStderr(value: unknown): { restore: () => void } {
  const original = Object.getOwnPropertyDescriptor(process, "stderr");
  if (!original?.configurable) throw new Error("process.stderr is not swappable: the failsafe test cannot run");
  Object.defineProperty(process, "stderr", { value, configurable: true, writable: true });
  return {
    restore: () => {
      Object.defineProperty(process, "stderr", original);
    },
  };
}

async function settle(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("AzDO 3155: the registry-saturated emit is fail-safe", () => {
  it("an asynchronous EPIPE on stderr does not crash the process", async () => {
    const fake = new ClosedPipeStderr();
    const { restore } = setProcessStderr(fake);
    try {
      // Install the failing stderr first, then trigger the saturation
      // episode so the event's stderr fallback writes into the closed pipe.
      // Before the fix the asynchronous EPIPE is uncaught and takes the
      // process down; after the fix it is consumed.
      saturateRegistry("epipe-in-process");
      // The emit path must have attached its own error handler before the
      // write returned (the asynchronous EPIPE has an owner).
      expect(fake.listenerCount("error")).toBeGreaterThan(0);
      await settle();
    } finally {
      restore();
    }
  });

  it("a stderr stream that is not writable gets no write at all", () => {
    // Clear the previous episode so the next saturation emits again.
    releaseSecrets("epipe-in-process");
    let writes = 0;
    const { restore } = setProcessStderr({
      writable: false,
      destroyed: false,
      write() {
        writes += 1;
        return false;
      },
    });
    try {
      saturateRegistry("epipe-unwritable");
    } finally {
      restore();
    }
    expect(writes).toBe(0);
  });

  it("a real child process with a closed stderr pipe exits 0 (not 1)", async () => {
    const tsxBin = fileURLToPath(new URL("../../../node_modules/.bin/tsx", import.meta.url));
    const fixture = fileURLToPath(new URL("./support/epipe-fixture.ts", import.meta.url));
    expect(existsSync(tsxBin)).toBe(true);
    // node_modules/.bin/tsx is a shebang shell wrapper: spawn it directly,
    // never as a node script argument.
    const child = spawn(tsxBin, [fixture], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Close the pipe's read end immediately: every child write to stderr
    // now faces EPIPE on flush.
    child.stderr?.destroy();
    child.stdout?.destroy();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (exitCode) => resolve(exitCode));
    });
    expect(code).toBe(0);
  }, 30_000);

  it("a second saturation episode against the same closed pipe still exits 0 (the guard is persistent, not once)", async () => {
    const tsxBin = fileURLToPath(new URL("../../../node_modules/.bin/tsx", import.meta.url));
    const fixture = fileURLToPath(new URL("./support/epipe-fixture-two-episodes.ts", import.meta.url));
    // node_modules/.bin/tsx is a shebang shell wrapper: spawn it directly,
    // never as a node script argument.
    const child = spawn(tsxBin, [fixture], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.destroy();
    child.stdout?.destroy();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (exitCode) => resolve(exitCode));
    });
    // A self-removing once-guard consumes episode 1's EPIPE and leaves
    // episode 2 unhandled: exit 1. The persistent guard survives both.
    expect(code).toBe(0);
  }, 30_000);

  it("two in-process episodes on the same failing stream are both guarded", async () => {
    const fake = new ClosedPipeStderr();
    const { restore } = setProcessStderr(fake);
    try {
      saturateRegistry("epipe-in-process-2");
      await settle();
      // Episode 2: every prior owner is released first (a single release
      // leaves other owners' pending holds keeping the registry saturated,
      // which would swallow the second episode), the re-saturation emits
      // again, and the SAME persistent guard must consume the second
      // asynchronous EPIPE.
      for (const owner of [...owners]) releaseSecrets(owner);
      saturateRegistry("epipe-in-process-3");
      await settle();
    } finally {
      restore();
    }
  });
});
