import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import * as redact from "../src/redact";
import { discoverSourceDirs, scanSources, type Site } from "./support/callsite-scan";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

// The choke-point functions of src/redact.ts. The test checks that these names exist as
// exports; it does NOT list call sites - those are discovered below.
const CHOKE_NAMES = redact.CHOKE_POINT_EXPORTS;
// The routed names beyond the choke point. The gateway's timing-safe bearer
// comparison helper (AzDO 3153) is an authorizer, not a redactor: it consumes
// the inbound Authorization value (and the expected `Bearer` template) for a
// constant-time comparison, so the `Bearer` template at its call sites is
// compared, never emitted. The scanner trusts the name exactly like the
// choke-point names, so the name is pinned to its exported function below.
const EXTRA_ROUTED_NAMES = ["timingSafeSecretsMatch"] as const;
// The implementation of the choke point itself is exempt from the scan.
const CHOKE_POINT_FILE = "packages/multi-account-core/src/redact.ts";

function describeSites(sites: readonly Site[]): string {
  return sites.map((s) => `  ${s.kind} ${s.file}:${s.line}  ${s.text}`).join("\n");
}

describe("the call-site scanner finds no unrouted error-format, log, output or Authorization site of the shapes it detects in the shipped sources", () => {
  const dirs = discoverSourceDirs(REPO_ROOT);
  const scan = scanSources({ root: REPO_ROOT, dirs, chokeNames: [...CHOKE_NAMES, ...EXTRA_ROUTED_NAMES], exemptFiles: [CHOKE_POINT_FILE] });

  test("the choke point exports the functions the scan treats as routing", () => {
    expect(CHOKE_NAMES.length).toBeGreaterThan(0);
    for (const name of CHOKE_NAMES) {
      expect(typeof (redact as Record<string, unknown>)[name], `${name} must be an exported function of src/redact.ts`).toBe("function");
    }
  });

  test("the extension routed names exist as the exported functions they are trusted to be", async () => {
    const timingSafe = await import("../../gateway/src/timing-safe");
    for (const name of EXTRA_ROUTED_NAMES) {
      expect(typeof (timingSafe as Record<string, unknown>)[name], `${name} must be an exported function of packages/gateway/src/timing-safe.ts`).toBe("function");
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

  test.each(["error-format", "sink-argument", "authorization-header", "log-sink"] as const)("the scanner finds no unrouted %s site of the shapes it detects", (kind) => {
    const unrouted = scan.sites.filter((s) => s.kind === kind && !s.routed);
    expect(unrouted, `unrouted ${kind} sites:\n${describeSites(unrouted)}`).toEqual([]);
  });

  test("the shared log/audit sink wrappers the scan finds (debugLog, createRequestLog) apply the choke point to their parameter uses", () => {
    const unrouted = scan.sinkWrappers.filter((w) => !w.routed);
    expect(unrouted, `sink wrappers without a choke call:\n${unrouted.map((w) => `  ${w.name} ${w.file}:${w.line}`).join("\n")}`).toEqual([]);
  });
});

describe("the discovery can fail: it reports a planted unrouted site of the four kinds", () => {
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
    expect(unrouted("authorization-header").length).toBeGreaterThanOrEqual(1);
    expect(unrouted("error-format").length).toBeGreaterThanOrEqual(2);
    // the `.message` of the caught value inside console.error, and the token inside the Error message
    expect(unrouted("sink-argument").map((site) => site.text).sort()).toEqual(["accessToken", "error.message"]);
    expect(unrouted("log-sink")).toHaveLength(2);
    expect(result.sinkWrappers.filter((w) => !w.routed)).toHaveLength(1);
    expect(result.sites.filter((s) => s.routed).length).toBeGreaterThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------
// The detection is syntax-tree based, with name matching in these places:
// ERROR_NAME (parameter names), LOG_LIKE (callee text), CREDENTIAL_NAME with
// NON_SECRET_SUFFIX, the choke-point names (matched by callee identifier text)
// and the sink-wrapper names debugLog and createRequestLog. The shapes below
// are the listed evasions of a scan that matches on the catch-variable name;
// they must be reported when unrouted.
// ---------------------------------------------------------------------------
const PRELUDE = [
  "declare const client: { app: { log(entry: unknown): Promise<void> } };",
  "declare const logger: { warn(...args: unknown[]): void; info(...args: unknown[]): void };",
  "declare const log: { error(...args: unknown[]): void };",
  "declare function emit(...args: unknown[]): void;",
  "declare function scrub(text: unknown): string;",
  "declare function errorMessage(error: unknown): string;",
  "declare function redactValue<T>(value: T): T;",
  "declare function bearerAuthorization(token: string, source: string): string;",
  "declare function work(): Promise<void>;",
  "declare const token: string;",
  "declare const headers: { set(name: string, value: string): void; [name: string]: unknown };",
].join("\n");

function scanSnippet(body: string) {
  const root = mkdtempSync(join(tmpdir(), "callsite-seed-"));
  try {
    mkdirSync(join(root, "packages", "x", "src"), { recursive: true });
    writeFileSync(join(root, "packages", "x", "src", "seed.ts"), `${PRELUDE}\n${body}\n`);
    return scanSources({ root, dirs: discoverSourceDirs(root), chokeNames: CHOKE_NAMES });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const unroutedOf = (result: ReturnType<typeof scanSnippet>): Site[] => [
  ...result.sites.filter((s) => !s.routed),
  ...result.sinkWrappers.filter((w) => !w.routed).map((w) => ({ kind: "log-sink" as const, file: w.file, line: w.line, text: w.name, routed: false })),
];

const EVASIONS: Array<[string, string]> = [
  ["(error as Error).message", "export async function f() { try { await work(); } catch (error) { return (error as Error).message; } }"],
  ["(error as Error).stack", "export async function f() { try { await work(); } catch (error) { return `${(error as Error).stack}`; } }"],
  ["error!.message", "export async function f() { try { await work(); } catch (error) { return error!.message; } }"],
  ["(error)?.message", "export async function f() { try { await work(); } catch (error) { return (error)?.message; } }"],
  ["catch variable named ex", "export async function f() { try { await work(); } catch (ex) { return String(ex); } }"],
  ["catch variable named failure", "export async function f() { try { await work(); } catch (failure) { return `bad: ${failure}`; } }"],
  ["destructured catch binding", "export async function f() { try { await work(); } catch ({ message }) { return `bad: ${message}`; } }"],
  ["string concatenation of a caught value", "export async function f() { try { await work(); } catch (boom) { return 'x' + boom; } }"],
  ["array join of a caught value", "export async function f() { try { await work(); } catch (boom) { return ['x', boom].join(' '); } }"],
  [".catch callback parameter", "export const f = work().catch((x) => console.error(x.message));"],
  [".catch function expression parameter", "export const f = work().catch(function (oops) { return String(oops); });"],
  ["raw error to logger.warn", "export async function f() { try { await work(); } catch (error) { logger.warn('x', error); } }"],
  ["raw error to console.error under another name", "export async function f() { try { await work(); } catch (failure) { console.error('x', failure); } }"],
  ["raw error to log.error", "export async function f() { try { await work(); } catch (ex) { log.error(ex); } }"],
  ["raw error to emit", "export async function f() { try { await work(); } catch (err) { emit(err); } }"],
  ["raw error to a log-named function", "declare function auditLogEntry(e: unknown): void;\nexport async function f() { try { await work(); } catch (ex) { auditLogEntry(ex); } }"],
  ['"Bearer " + token', "export const header = 'Bearer ' + token;"],
  ['["Bearer", t].join(" ")', "export const header = ['Bearer', token].join(' ');"],
  ['"Bearer ".concat(t)', "export const header = 'Bearer '.concat(token);"],
  ["authorization header set from a raw value", "export function f() { headers.set('authorization', token); }"],
  ["x-api-key header set from a raw value", "export function f() { headers['x-api-key'] = token; }"],
  ["authorization property from a raw value", "export const h = { authorization: token };"],
  ["new Response body with a caught value", "export async function f() { try { await work(); } catch (ex) { return new Response(`bad ${ex}`); } }"],
  ["sendWebSocketError with an upstream .message", "declare function sendWebSocketError(ctx: unknown, code: string, message: string): Promise<void>;\nexport async function f(r: { error?: { message?: string } }) { await sendWebSocketError({}, 'x', r.error?.message ?? 'd'); }"],
  ["new Response body with a payload .message", "export function f(r: { message: string }) { return new Response(JSON.stringify({ error: { message: r.message } })); }"],
  ["log sink with one scrubbed argument and one raw", "export function f(a: unknown, b: unknown) { return client.app.log(redactValue(a), b); }"],
  ["log sink with a choke call only inside a field", "export function f(e: unknown) { return client.app.log({ body: { error: errorMessage(e), raw: String(e) } }); }"],
  ["wrapper that scrubs one field but writes another", "export function debugLog(c: typeof client, message: string, extra?: unknown) { c.app.log(redactValue({ body: { message } })); c.app.log({ body: { extra } }); }"],
  ["wrapper with a scrubbed path and a raw return", "export function createRequestLog(input: { message: string }, store: { insert(v: unknown): number }) { if (input.message.length > 3) return store.insert(input); const safe = redactValue(input); return store.insert(safe); }"],
];

const ROUTED: Array<[string, string]> = [
  ["errorMessage on a cast catch variable", "export async function f() { try { await work(); } catch (error) { return errorMessage(error as Error); } }"],
  ["scrubbed string of a catch variable named ex", "export async function f() { try { await work(); } catch (ex) { return scrub(String(ex)); } }"],
  ["a .catch callback routed through the choke point", "export const f = work().catch((x) => console.error(errorMessage(x)));"],
  ["rethrow and cause use only", "export async function f() { try { await work(); } catch (ex) { throw new Error('wrapped', { cause: ex }); } }"],
  ["a logger call with a scrubbed error", "export async function f() { try { await work(); } catch (error) { logger.warn('x', errorMessage(error)); } }"],
  ["sendWebSocketError with a scrubbed upstream message", "declare function sendWebSocketError(ctx: unknown, code: string, message: string): Promise<void>;\ndeclare function scrubIfString<T>(v: T): T;\nexport async function f(r: { error?: { message?: string } }) { await sendWebSocketError({}, 'x', scrubIfString(r.error?.message) ?? 'd'); }"],
  ["bearerAuthorization", "export const h = { authorization: bearerAuthorization(token, 'seed') };"],
  ["a literal header value", "export function f() { headers.set('authorization', 'Bearer'); }"],
  ["deleting the header", "export function f() { delete headers['x-api-key']; }"],
  ["a fully scrubbed wrapper", "export function debugLog(c: typeof client, message: string, extra?: unknown) { c.app.log(redactValue({ body: { message, extra } })); }"],
  ["a wrapper that routes every use of its input", "export function createRequestLog(input: { message: string }, store: { insert(v: unknown): number }) { const safe = redactValue(input); if (safe.message.length > 3) return store.insert(safe); return store.insert(safe); }"],
];

describe("the discovery is syntax-tree based: the listed evasion shapes are reported and the listed routed shapes are accepted", () => {
  test.each(EVASIONS)("reports: %s", (_label, source) => {
    expect(unroutedOf(scanSnippet(source)).length, `${_label} must be reported as unrouted`).toBeGreaterThan(0);
  });

  test.each(ROUTED)("accepts: %s", (_label, source) => {
    const unrouted = unroutedOf(scanSnippet(source));
    expect(unrouted, describeSites(unrouted)).toEqual([]);
  });
});
