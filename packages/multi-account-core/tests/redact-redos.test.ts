import { performance } from "node:perf_hooks";
import { describe, expect, test } from "vitest";
import { errorMessage, keyShapeReason, MAX_REGISTRY_ENTRIES, redactValue, reconcileSecrets, scrub } from "../src/redact";
import { fabricateKey } from "./support/key-fixtures";
import { ADVERSARIAL_INPUT_CHARS, GROWTH_CEILING_FACTOR, SCALING_FLOOR_MS, SCRUB_TIME_BOUND_MS } from "./support/perf-bounds";

// The regexes in the scrub paths (JWT, Bearer, sk-ant, the segment splitter,
// the key shape checks) are probed with the shapes that make a naive pattern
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

// Both sizes are timed GROWTH_PROBE_COUNT times and the MEDIAN anchors the
// assertions. The median of 5 discards up to two slow and two fast outliers
// by construction (JIT warm-up, GC pauses, CI contention), which a single
// timed run cannot: on PR #120 the ceiling anchored to one noisy ~9 ms
// "first" run (bar ~72 ms) and the doubled-input run jittered to ~77 ms,
// failing the row in CI while the scan itself is linear. Timer jitter below
// SCALING_FLOOR_MS still dominates any single probe, so the floor stays.
const GROWTH_PROBE_COUNT = 5;
// Vitest's default per-test cap (5 s) must never be the flaky gate here; the
// real bounds are the assertions below, not the harness.
const GROWTH_ROW_TIMEOUT_MS = 60_000;

function medianProbe(run: (text: string) => unknown, text: string): number {
  const samples = Array.from({ length: GROWTH_PROBE_COUNT }, () => timed(() => run(text)));
  samples.sort((a, b) => a - b);
  return samples[Math.floor(GROWTH_PROBE_COUNT / 2)];
}

describe("scrubbing adversarial input stays under an absolute time bound and a coarse growth ceiling", () => {
  // A registry with a pool's worth of credentials is present during the probes.
  reconcileSecrets("redos-probe-pool", Array.from({ length: 40 }, () => fabricateKey(60)));

  describe.each(SHAPES)("%s", (_label, build) => {
    const input = build(ADVERSARIAL_INPUT_CHARS);
    const doubled = build(ADVERSARIAL_INPUT_CHARS * 2);

    test.each([
      ["scrub", (text: string) => scrub(text)],
      ["redactValue", (text: string) => redactValue({ body: { message: text } })],
      ["errorMessage", (text: string) => errorMessage(new Error(text))],
      ["keyShapeReason", (text: string) => keyShapeReason(text)],
    ] as const)("%s stays under the absolute time bound and the coarse growth ceiling", (_name, run) => {
      const first = medianProbe(run, input);
      expect(first, `${_name} on ${input.length} characters`).toBeLessThan(SCRUB_TIME_BOUND_MS);
      const second = medianProbe(run, doubled);
      // The doubled run carries the same absolute bound as the single run:
      // the bound (not the ratio below) is the assertion that bites on a
      // quadratic scan, so it holds at the larger size too.
      expect(second, `${_name} on ${doubled.length} characters`).toBeLessThan(SCRUB_TIME_BOUND_MS);
      // The growth ceiling stays coarse on purpose (doubling a linear scan
      // costs ~2x, a quadratic one ~4x, so it cannot tell them apart); it is
      // now anchored to medians instead of two single jittery runs.
      expect(second, `${_name} growth to ${doubled.length} characters`).toBeLessThan(Math.max(SCALING_FLOOR_MS, first * GROWTH_CEILING_FACTOR));
    }, GROWTH_ROW_TIMEOUT_MS);
  });

  test("the registry's segment splitting of a huge malformed value stays under the absolute time bound", () => {
    const hostile = " \n\r".repeat(ADVERSARIAL_INPUT_CHARS / 3);
    expect(timed(() => reconcileSecrets("redos-probe-hostile", [hostile]))).toBeLessThan(SCRUB_TIME_BOUND_MS);
  });

  test("scrubbing one 240 KB plain-text input with the registry at its entry bound stays under the absolute time bound", () => {
    for (let i = 0; i < MAX_REGISTRY_ENTRIES; i += 1) reconcileSecrets(`redos-fill:${i}`, [`f${i.toString(36).padStart(7, "0")}${"x".repeat(200)}`]);
    const text = "lorem ipsum ".repeat(ADVERSARIAL_INPUT_CHARS / 12);
    expect(timed(() => scrub(text))).toBeLessThan(SCRUB_TIME_BOUND_MS);
  });
});
