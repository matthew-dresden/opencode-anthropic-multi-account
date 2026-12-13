// A fixture child for redact-stderr-failsafe.test.ts (AzDO 3155), run by tsx.
//
// The parent attaches this process's stderr to a pipe and then closes the
// pipe's read end. Saturating the secret registry emits the typed,
// key-free registry-saturated event to stderr (no listener is installed).
// Before the fix the asynchronous EPIPE surfaces as an uncaught 'error'
// event and the process exits 1; after the fix the emit is fail-safe and
// the process exits 0 after a bounded number of event-loop turns.
import { reconcileSecrets } from "../../src/redact";

const values = Array.from(
  { length: 4_100 },
  (_, i) => `epipe-fixture-key-${i}-${"x".repeat(32)}`,
);
// 4,100 distinct forms exceed MAX_REGISTRY_ENTRIES (4096): the registry
// saturates and the registry-saturated event is emitted to stderr.
reconcileSecrets("epipe-fixture", values);

// Yield the event loop a bounded number of times without timers: an
// asynchronous EPIPE (if any) surfaces within these turns. Exit 0 means the
// process survived the emit.
let turns = 0;
function turn(): void {
  if (turns > 200) process.exit(0);
  turns += 1;
  setImmediate(turn);
}
turn();
