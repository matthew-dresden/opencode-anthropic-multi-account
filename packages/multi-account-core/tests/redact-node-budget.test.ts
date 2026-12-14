// AzDO 3154: redactValue must be work-bounded on shared-reference structures.
//
// The walk caps depth (MAX_DEPTH) and cuts cycles (ancestors set), but a
// shared sub-structure used to be re-walked once per reference path: a
// fan-out DAG with depth d and fan-out f re-visited the shared leaf f^d
// times (measured on the development machine: fan-out 8 at depth 7 took
// about 700 ms, growing roughly 7.5x per level). The fix is a memoizing
// walk (the first reference of a node carries its one bounded copy; LATER
// references become the [shared] marker, so the redacted output also stays
// JSON.stringify-linear) with a node budget that fails the remainder to the
// conservative redaction ([REDACTED]).
//
// The red test counts property reads on the shared leaf through a Proxy: the
// unbounded walk reads it once per path (f^d reads), the memoized walk reads
// it once. A second red test pins the serialized size: handing the shared
// copy to every reference preserved the input DAG's exponential path count
// in the OUTPUT and stalled the consumer's JSON.stringify one hop downstream
// (a fan-out-2 depth-24 DAG serialized to 1.7M characters before the
// flatten).
import { describe, expect, test } from "vitest";
import { REDACTED, redactValue, reconcileSecrets } from "../src/redact";
import * as redactModule from "../src/redact";

let ownerCount = 0;
function register(value: string): void {
  ownerCount += 1;
  reconcileSecrets(`node-budget-test:${ownerCount}`, [value]);
}

// The budget constant ships with the fix; before the fix it does not exist
// and the oversized-payload test below runs unbounded (and fails).
const MAX_WALK_NODES = (redactModule as { MAX_WALK_NODES?: number }).MAX_WALK_NODES;

// A counting Proxy over an object: every property read of the shared node
// increments the counter.
function countingProxy(target: Record<string, unknown>, counter: { reads: number }): Record<string, unknown> {
  return new Proxy(target, {
    get(nextTarget, prop, receiver) {
      counter.reads += 1;
      return Reflect.get(nextTarget, prop, receiver);
    },
  });
}

// A fan-out DAG: depth levels, each level a fresh object whose children are
// all the SAME node, so the leaf sits at the end of f^d distinct paths.
function fanoutDag(depth: number, fanout: number, leaf: unknown): unknown {
  let node = leaf;
  for (let level = 0; level < depth; level += 1) {
    const parent: Record<string, unknown> = {};
    for (let child = 0; child < fanout; child += 1) parent[`c${child}`] = node;
    node = parent;
  }
  return node;
}

describe("AzDO 3154: redactValue is work-bounded on shared-reference structures", () => {
  test("a fan-out DAG's shared leaf is read a bounded number of times (memoized walk)", () => {
    const counter = { reads: 0 };
    const leaf = countingProxy({ payload: "shared-leaf-value" }, counter);
    // Depth 14 sits inside MAX_DEPTH (16), so the depth cap cannot save the
    // walk: 2^14 = 16,384 distinct paths reach the leaf, and the unbounded
    // walk reads the shared leaf once per path (the memoized walk reads it
    // once, plus a small allowance).
    const dag = fanoutDag(14, 2, leaf);
    const out = redactValue(dag) as Record<string, unknown>;
    expect(out).toBeDefined();
    expect(counter.reads).toBeLessThanOrEqual(16);
  });

  test("a diamond-shared subtree is redacted at every reference (first reference full, later references [shared])", () => {
    const secret = "node-budget-diamond-secret-a1b2c3";
    register(secret);
    const shared = { token: secret };
    const root = { left: shared, right: { middle: shared, other: "kept" } };
    const out = redactValue(root) as unknown as { left: { token: string }; right: { middle: string; other: string } };
    expect(out.left.token).toBe(REDACTED);
    expect(out.right.middle).toBe("[shared]");
    expect(out.right.other).toBe("kept");
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  test("the serialized output of a shared-reference DAG is bounded (JSON.stringify stays linear)", () => {
    // The memo must not hand the SAME copy to every reference: the redacted
    // output would preserve the input DAG's exponential path count and the
    // consumer's JSON.stringify (client.app.log sinks serialize the entry)
    // would stall exactly where the walk no longer does. Later references
    // contribute a small marker; the serialized size stays linear in the
    // unique nodes. Red before the flatten: 2^14 paths serialized to ~500K
    // characters against this 10,000 bound. Depth 14 sits inside the depth
    // cap so the leaf content itself stays reachable.
    const dag = fanoutDag(14, 2, { payload: "shared-leaf-value" });
    const out = redactValue(dag) as Record<string, unknown>;
    const serialized = JSON.stringify(out);
    expect(serialized.length).toBeLessThan(10_000);
    expect(serialized).toContain("shared-leaf-value");
    expect(serialized).toContain("[shared]");
  });

  test("a cycle through a shared node is still cut ([circular]) and bounded", () => {
    const counter = { reads: 0 };
    const leafTarget: Record<string, unknown> = { payload: "cycle-leaf" };
    const leaf = countingProxy(leafTarget, counter);
    const shared: Record<string, unknown> = { child: leaf };
    shared.self = shared; // the cycle
    const root = { one: shared, two: shared, three: shared };
    const out = redactValue(root);
    expect(JSON.stringify(out)).toContain("[circular]");
    // The shared cycle head is walked once, not once per reference path.
    expect(counter.reads).toBeLessThanOrEqual(16);
  });

  test("an oversized payload (beyond the node budget) fails the remainder to the conservative redaction", () => {
    // Without the fix MAX_WALK_NODES is undefined; the test then asserts the
    // unbounded walk's output (every item kept) and fails.
    const budget = typeof MAX_WALK_NODES === "number" && MAX_WALK_NODES > 0 ? MAX_WALK_NODES : 0;
    const oversized = Array.from({ length: budget + 1_000 }, (_, i) => `item-${i}`);
    const out = redactValue(oversized) as unknown[];
    expect(out.length).toBe(budget + 1_000);
    if (budget > 0) {
      // Early entries inside the budget are walked as usual...
      expect(out[0]).toBe("item-0");
      // ...and the tail beyond the budget is conservatively [REDACTED].
      expect(out[out.length - 1]).toBe(REDACTED);
      expect(out[out.length - 2]).toBe(REDACTED);
    } else {
      // Red branch: no budget exists, so the walk was unbounded and the tail
      // is plain text - the defect AzDO 3154 tracks.
      expect(out[out.length - 1]).toBe(REDACTED);
    }
  });
});
