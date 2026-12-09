import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import * as redact from "../src/redact";
import { discoverSourceDirs, scanSources, type Site } from "./support/callsite-scan";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

// The choke-point functions of src/redact.ts. The test proves each exists as
// an export; it does NOT list call sites - those are discovered below.
const CHOKE_NAMES = redact.CHOKE_POINT_EXPORTS;
// The implementation of the choke point itself is exempt from the scan.
const CHOKE_POINT_FILE = "packages/multi-account-core/src/redact.ts";

function describeSites(sites: readonly Site[]): string {
  return sites.map((s) => `  ${s.kind} ${s.file}:${s.line}  ${s.text}`).join("\n");
}

describe("every error-format, log, output and Authorization site is routed through the key-material choke point", () => {
  const dirs = discoverSourceDirs(REPO_ROOT);
  const scan = scanSources({ root: REPO_ROOT, dirs, chokeNames: CHOKE_NAMES, exemptFiles: [CHOKE_POINT_FILE] });

  test("the choke point exports every function the scan treats as routing", () => {
    expect(CHOKE_NAMES.length).toBeGreaterThan(0);
    for (const name of CHOKE_NAMES) {
      expect(typeof (redact as Record<string, unknown>)[name], `${name} must be an exported function of src/redact.ts`).toBe("function");
    }
  });

  test("the discovery is not silently empty (it must see the tree it polices)", () => {
    expect(dirs.length).toBeGreaterThanOrEqual(8);
    expect(scan.files.length).toBeGreaterThan(100);
    expect(scan.sinkCalls).toBeGreaterThan(100);
    expect(scan.errorFormatCandidates).toBeGreaterThan(100);
    expect(scan.sites.filter((s) => s.kind === "authorization-header").length).toBeGreaterThanOrEqual(10);
    expect(scan.sites.filter((s) => s.kind === "log-sink").length).toBeGreaterThanOrEqual(5);
    expect(scan.sinkWrappers.map((w) => w.name).sort()).toEqual(expect.arrayContaining(["createRequestLog", "debugLog"]));
  });

  test.each(["error-format", "sink-argument", "authorization-header", "log-sink"] as const)("no unrouted %s site exists in the shipped sources", (kind) => {
    const unrouted = scan.sites.filter((s) => s.kind === kind && !s.routed);
    expect(unrouted, `unrouted ${kind} sites:\n${describeSites(unrouted)}`).toEqual([]);
  });

  test("every shared log/audit sink wrapper (debugLog, createRequestLog) applies the choke point in its body", () => {
    const unrouted = scan.sinkWrappers.filter((w) => !w.routed);
    expect(unrouted, `sink wrappers without a choke call:\n${unrouted.map((w) => `  ${w.name} ${w.file}:${w.line}`).join("\n")}`).toEqual([]);
  });
});

describe("the discovery can fail: it reports a planted unrouted site of every kind", () => {
  const planted = mkdtempSync(join(tmpdir(), "callsite-scan-"));
  afterAll(() => rmSync(planted, { recursive: true, force: true }));

  test("unrouted sites are found, routed sites are accepted", () => {
    mkdirSync(join(planted, "packages", "x", "src"), { recursive: true });
    writeFileSync(
      join(planted, "packages", "x", "src", "sample.ts"),
      [
        "declare const client: { app: { log(entry: unknown): Promise<void> } };",
        "declare function scrub(text: unknown): string;",
        "declare function redactValue<T>(value: T): T;",
        "declare function bearerAuthorization(token: string, source: string): string;",
        "export function debugLog(message: string): void { client.app.log({ message }); }",
        "export async function f(accessToken: string): Promise<void> {",
        "  try { await fetch('http://x', { headers: { Authorization: `Bearer ${accessToken}` } }); }",
        "  catch (error) {",
        "    console.error(`failed: ${error instanceof Error ? error.message : String(error)}`);",
        "    console.error(scrub(error instanceof Error ? error.message : String(error)));",
        "    await client.app.log({ body: { extra: { error: String(error) } } });",
        "    await client.app.log(redactValue({ body: { extra: { ok: 1 } } }));",
        "    throw new Error(`bad ${accessToken}`);",
        "  }",
        "  const ok = { Authorization: bearerAuthorization(accessToken, 'sample') };",
        "  void ok;",
        "}",
        "",
      ].join("\n"),
    );
    const result = scanSources({ root: planted, dirs: discoverSourceDirs(planted), chokeNames: CHOKE_NAMES });
    const unrouted = (kind: string) => result.sites.filter((s) => s.kind === kind && !s.routed);
    expect(unrouted("authorization-header")).toHaveLength(1);
    expect(unrouted("error-format").length).toBeGreaterThanOrEqual(2);
    expect(unrouted("sink-argument")).toHaveLength(1);
    expect(unrouted("log-sink")).toHaveLength(2);
    expect(result.sinkWrappers.filter((w) => !w.routed)).toHaveLength(1);
    expect(result.sites.filter((s) => s.routed).length).toBeGreaterThanOrEqual(3);
  });
});
