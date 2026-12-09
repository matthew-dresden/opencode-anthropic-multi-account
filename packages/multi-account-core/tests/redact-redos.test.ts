import { performance } from "node:perf_hooks";
import { describe, expect, test } from "vitest";
import { errorMessage, keyShapeReason, MAX_REGISTRY_ENTRIES, redactValue, reconcileSecrets, scrub } from "../src/redact";
import { fabricateKey } from "./support/key-fixtures";
import { ADVERSARIAL_INPUT_CHARS, LINEAR_SCALING_FACTOR, SCALING_FLOOR_MS, SCRUB_TIME_BOUND_MS } from "./support/perf-bounds";

// Every regex in the scrub paths (JWT, Bearer, sk-ant, the segment splitter,
// the key shape checks) is probed with the shapes that make a naive pattern
// backtrack: repeated prefixes, near-miss separators, long runs of the
// character class, and long separator runs.
const SHAPES: Array<[string, (chars: number) => string]> = [
  ["eyJ repeated", (n) => "eyJ".repeat(Math.ceil(n / 3))],
  ["eyJa. repeated", (n) => "eyJa.".repeat(Math.ceil(n / 5))],
  ["eyJa.eyJa<space> repeated", (n) => "eyJa.eyJa ".repeat(Math.ceil(n / 10))],
  ["eyJ run then dot", (n) => `eyJ${"a".repeat(n)}.`],
  ["Bearer repeated", (n) => "Bearer ".repeat(Math.ceil(n / 7))],
  ["Bearer then whitespace run", (n) => `Bearer${" ".repeat(n)}`],
  ["Bearer comma runs", (n) => "Bearer ,".repeat(Math.ceil(n / 8))],
  ["sk-ant- repeated", (n) => "sk-ant-".repeat(Math.ceil(n / 7))],
  ["sk-ant- then class run", (n) => `sk-ant-${"a-".repeat(Math.ceil(n / 2))}!`],
  ["separator run", (n) => " \n\r\t\u0000".repeat(Math.ceil(n / 5))],
  ["non-ASCII run", (n) => "é".repeat(n)],
  ["plain text", (n) => "lorem ipsum ".repeat(Math.ceil(n / 12))],
];

function timed(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe("scrubbing is linear on adversarial input", () => {
  // A realistic registry (a pool's worth of credentials) is present for every probe.
  reconcileSecrets("redos-probe-pool", Array.from({ length: 40 }, () => fabricateKey(60)));

  describe.each(SHAPES)("%s", (_label, build) => {
    const input = build(ADVERSARIAL_INPUT_CHARS);
    const doubled = build(ADVERSARIAL_INPUT_CHARS * 2);

    test.each([
      ["scrub", (text: string) => scrub(text)],
      ["redactValue", (text: string) => redactValue({ body: { message: text } })],
      ["errorMessage", (text: string) => errorMessage(new Error(text))],
      ["keyShapeReason", (text: string) => keyShapeReason(text)],
    ] as const)("%s stays under the bound and scales linearly", (_name, run) => {
      const first = timed(() => run(input));
      expect(first, `${_name} on ${input.length} characters`).toBeLessThan(SCRUB_TIME_BOUND_MS);
      const second = timed(() => run(doubled));
      expect(second, `${_name} on ${doubled.length} characters`).toBeLessThan(Math.max(SCALING_FLOOR_MS, first * LINEAR_SCALING_FACTOR));
    });
  });

  test("the registry's own segment splitting of a huge malformed value is linear too", () => {
    const hostile = " \n\r".repeat(ADVERSARIAL_INPUT_CHARS / 3);
    expect(timed(() => reconcileSecrets("redos-probe-hostile", [hostile]))).toBeLessThan(SCRUB_TIME_BOUND_MS);
  });

  test("scrubbing 240 KB of plain text with the registry at its entry bound needs no scanned-length cap", () => {
    for (let i = 0; i < MAX_REGISTRY_ENTRIES; i += 1) reconcileSecrets(`redos-fill:${i}`, [`f${i.toString(36).padStart(7, "0")}${"x".repeat(200)}`]);
    const text = "lorem ipsum ".repeat(ADVERSARIAL_INPUT_CHARS / 12);
    expect(timed(() => scrub(text))).toBeLessThan(SCRUB_TIME_BOUND_MS);
  });
});
