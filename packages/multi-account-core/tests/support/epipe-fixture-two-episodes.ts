// A two-episode fixture child for redact-stderr-failsafe.test.ts (AzDO
// 3155), run by tsx.
//
// The parent attaches this process's stderr to a pipe and then closes the
// pipe's read end. This fixture drives TWO saturation episodes with the
// event loop settled between them (the judge probe's exact pattern):
// episode 1 saturates the registry (the registry-saturated event is emitted
// to stderr), the process yields a bounded number of turns so episode 1's
// asynchronous EPIPE surfaces and is consumed, then everything is released
// and a second saturation fires a second write to the same closed pipe with
// the SAME guard state. A self-removing `once` guard survives episode 1 and
// crashes on episode 2 (judge probe: exit 1). Expected after the fix: the
// guard is persistent, both asynchronous EPIPEs are consumed, and the
// process exits 0.
import { releaseSecrets, reconcileSecrets } from "../../src/redact";

const TURNS_PER_PHASE = 50;
const PHASES = 2;

function saturate(owner: string): void {
  const values = Array.from(
    { length: 4_100 },
    (_, i) => `epipe-fixture-two-${owner}-${i}-${"x".repeat(32)}`,
  );
  reconcileSecrets(owner, values); // > MAX_REGISTRY_ENTRIES (4096): the event is emitted to stderr
}

saturate("epipe-fixture-two:a"); // episode 1
releaseSecrets("epipe-fixture-two:a"); // clears the saturated state so episode 2 can fire

let turnsLeft = TURNS_PER_PHASE * PHASES;
let episode2Fired = false;
function turn(): void {
  if (turnsLeft === TURNS_PER_PHASE && !episode2Fired) {
    // Episode 1's turns have settled: fire episode 2 against the same
    // closed pipe.
    episode2Fired = true;
    saturate("epipe-fixture-two:b");
  }
  if (turnsLeft <= 0) process.exit(0);
  turnsLeft -= 1;
  setImmediate(turn);
}
turn();
