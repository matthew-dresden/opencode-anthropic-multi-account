import { randomInt } from "node:crypto";
import { inspect } from "node:util";
import { bearerAuthorization } from "../../src/redact";

/**
 * Shared fixtures for the key-material hygiene tests. The keys these tests use
 * for key-leak assertions are fabricated at run time from random characters,
 * so the assertions do not depend on a committed secret. A malformed fixture
 * key has several random segments joined by a malformed separator, so a leak
 * of one segment (including the tail after an interior newline) is
 * detectable. A few obviously fake literals shaped like credentials are
 * committed elsewhere, to exercise the fallback patterns: in
 * tests/redact.test.ts (an sk-ant-, a JWT-shaped and a Bearer literal), in
 * tests/redact-redos.test.ts (repeated prefixes such as `eyJ`, `Bearer ` and
 * `sk-ant-`) and in the older tests/auth-migration.test.ts (`sk-ant-xxx`).
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

export function randomChars(length: number): string {
  // randomInt draws an unbiased index in [0, ALPHABET.length) from the CSPRNG
  // (no modulo reduction of raw bytes).
  let out = "";
  for (let i = 0; i < length; i += 1) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

/** A well-formed fabricated key: visible ASCII only, no separators. */
export function fabricateKey(length = 48): string {
  return `${randomChars(length)}`;
}

export interface MalformedKeyCase {
  label: string;
  key: string;
  /** The random segments the key is made of (none of them should surface). */
  segments: string[];
  /** True when the Node runtime itself rejects the key as a header value (so a fetch never reaches the network). */
  hostRejects: boolean;
}

function joined(label: string, separator: string, hostRejects: boolean, segmentCount = 3, segmentLength = 24): MalformedKeyCase {
  const segments = Array.from({ length: segmentCount }, () => randomChars(segmentLength));
  return { label, key: segments.join(separator), segments, hostRejects };
}

/**
 * The malformed keys Node's Headers.set rejects (interior LF, CR, CRLF, NUL,
 * mixed control characters, and one key of at least 64 KiB with an interior
 * newline), so the host refuses them before any network I/O.
 */
export function malformedKeyCases(): MalformedKeyCase[] {
  // Memoized: the registry is process-global and has a size limit (a 66 KiB
  // key registers about 200 KB of it), so a test file should not build several
  // distinct 64 KiB keys.
  cachedMalformed ??= buildMalformedKeyCases();
  return cachedMalformed;
}

let cachedMalformed: MalformedKeyCase[] | undefined;

function buildMalformedKeyCases(): MalformedKeyCase[] {
  const longSegments = [randomChars(33 * 1024), randomChars(33 * 1024)];
  return [
    joined("interior newline", "\n", true),
    joined("interior CR", "\r", true),
    joined("CRLF", "\r\n", true),
    joined("NUL", "\u0000", true),
    joined("mixed control characters", "\n\u0001\r", true),
    { label: "very long key (>= 64 KiB, interior newline)", key: longSegments.join("\n"), segments: longSegments, hostRejects: true },
  ];
}

/**
 * Malformed keys that Node's Headers.set accepts (probed with Node 22.23.2:
 * Headers.set rejects NUL, CR, LF and any character above U+00FF, and accepts
 * tab, SOH, DEL, space and U+00E9). Do not hand these to a real fetch: it
 * would reach the network. They exercise the shape check at load and the
 * helpers.
 */
export function hostAcceptedMalformedKeyCases(): MalformedKeyCase[] {
  cachedAccepted ??= [
    joined("tab", "\t", false),
    joined("other control character (SOH)", "\u0001", false),
    joined("space", " ", false),
    joined("DEL", "\u007f", false),
    joined("non-ASCII", "é", false),
  ];
  return cachedAccepted;
}

let cachedAccepted: MalformedKeyCase[] | undefined;

/**
 * The substrings of the key that must not appear in an output: the key, its
 * JSON-escaped form, each segment and its JSON-escaped form, and the
 * 8-character windows of each segment (a segment over 512 characters is
 * sampled with a stride of 997, and its first and last window are included).
 */
export function forbiddenFragments(testCase: MalformedKeyCase): string[] {
  const out = new Set<string>([testCase.key, JSON.stringify(testCase.key).slice(1, -1)]);
  for (const segment of testCase.segments) {
    out.add(segment);
    out.add(JSON.stringify(segment).slice(1, -1));
    const window = 8;
    const stride = segment.length > 512 ? 997 : 1;
    for (let i = 0; i + window <= segment.length; i += stride) out.add(segment.slice(i, i + window));
    out.add(segment.slice(0, window));
    out.add(segment.slice(-window));
  }
  return [...out].filter((fragment) => fragment.length > 0);
}

export function assertNoKeyIn(label: string, testCase: MalformedKeyCase, output: string): void {
  for (const fragment of forbiddenFragments(testCase)) {
    if (output.includes(fragment)) {
      const shown = fragment.length > 24 ? `${fragment.slice(0, 4)}...(${fragment.length} chars)` : "<short fragment>";
      throw new Error(`${label}: output carries key material (a ${fragment.length}-char fragment starting ${JSON.stringify(shown)}) [case: ${testCase.label}]`);
    }
  }
}

/** The REAL Node error for a header value the host refuses (undici echoes the value in the message). */
export function nodeHeaderError(headerValue: string): Error {
  try {
    new Headers().set("authorization", headerValue);
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("fixture invariant: the Node runtime was expected to refuse this header value");
}

/** A real error with the key in a 3-deep cause chain (the innermost is the real Node header error). */
export function nestedCauseError(key: string): Error {
  const host = nodeHeaderError(`Bearer ${key}`);
  const middle = new Error("middle layer failed", { cause: host });
  return new Error("outer layer failed", { cause: middle });
}

/** An error with the key in an own property and in the stack text. */
export function keyCarryingError(key: string): Error {
  const error = new Error(`request failed for ${key}`);
  Object.assign(error, { detail: key, nested: { header: `Bearer ${key}` } });
  return error;
}

/** The renderings of a thrown value this fixture produces: String, inspect, message, stack, JSON, and the cause chain. */
export function serializeEverything(thrown: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || seen.has(value)) return;
    seen.add(value);
    parts.push(String(value));
    parts.push(inspect(value, { depth: null, showHidden: true }));
    if (value instanceof Error) {
      parts.push(value.message, String(value.stack));
      parts.push(JSON.stringify(value, Object.getOwnPropertyNames(value)));
      parts.push(JSON.stringify(value));
      visit(value.cause, depth + 1);
    }
  };
  visit(thrown, 0);
  return parts.join("\n");
}

/**
 * A key becomes known to the scrubber when a storage or account-table load, a
 * write, or bearerAuthorization() registers it; a token freshly returned by an
 * OAuth exchange is unknown until one of those happens. This performs the
 * bearerAuthorization() registration, for sink tests that start downstream of
 * it (the refusal it triggers for a malformed key is the expected outcome and
 * is ignored here).
 */
export function enterProcess(testCase: MalformedKeyCase): void {
  try {
    bearerAuthorization(testCase.key, "key-leak test fixture");
  } catch {
    // refused: the registration happened before the shape check
  }
}
