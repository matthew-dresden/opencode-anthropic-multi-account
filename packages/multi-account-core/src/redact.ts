/**
 * The single key-material choke point.
 *
 * Every credential the plugins and the gateway handle (OAuth access and
 * refresh tokens, the Authorization header value built from them) is made
 * known to this module when it enters the process (storage load, account
 * table load, or the moment an Authorization header is built). Every error
 * message and every log, audit or output field is then routed through
 * scrub() / redactValue() / errorMessage(), so a known credential does not
 * reach a thrown message, a stack, a cause chain, a JSON-serialized error,
 * the host log channel, the request audit log or a client response, whatever
 * code path produced the text.
 *
 * Why: on Node 22 the host's own Headers.set / fetch error embeds the whole
 * offending header VALUE (the credential) in its message when the value
 * carries an interior newline, CR or NUL. Under Bun the host error carries no
 * such text, so the leak only exists on the runtime this ships to.
 *
 * Dependency-free (node:util only) and import-cycle-free: every other module
 * imports this one, it imports none of them.
 *
 * ---------------------------------------------------------------------------
 * Constants (documented here, nowhere else):
 *
 *   MIN_SECRET_CHARS       8      shortest value or segment the registry will
 *                                 hold. A shorter string is NOT registered:
 *                                 replacing a handful of characters everywhere
 *                                 would garble ordinary text. Real credentials
 *                                 are never that short; values shorter than
 *                                 this are not scrubbed.
 *   MAX_KEY_CHARS          16384  longest credential the load check accepts;
 *                                 a longer one is refused as `too-long` (it is
 *                                 still registered, with its segments, before
 *                                 the refusal, so the refusal cannot leak it;
 *                                 a value too large for the registry budget
 *                                 below is refused as `registry-full`).
 *   MAX_SEGMENTS_PER_SECRET 16    separator-delimited segments registered per
 *                                 credential (a malformed credential echoed by
 *                                 a runtime may be split at any character
 *                                 outside visible ASCII (whitespace, control
 *                                 or non-ASCII); each long piece is still
 *                                 recognisable).
 *   MAX_REGISTRY_ENTRIES   4096   strings the registry holds in total.
 *   MAX_REGISTRY_CHARS     1 MiB  characters the registry holds in total.
 *   MAX_LISTED_FAILURES    10     entries a refusal message lists before it
 *                                 counts the rest ("and N more").
 *   MASK_MIN_LENGTH        16     a credential shorter than this is masked
 *                                 entirely (nothing of it is shown).
 *   MASK_VISIBLE_CHARS     4      the most a mask ever shows: the LAST four
 *                                 characters, never any leading character.
 *
 * Registry eviction policy: NONE, deliberately, and it fails closed. The
 * registry never evicts: evicting a credential that is still live would let it
 * leak. When registering a credential would exceed MAX_REGISTRY_ENTRIES or
 * MAX_REGISTRY_CHARS, registerSecret() registers NOTHING for it and returns
 * false, and the loader refuses the whole pool with a typed KeyMaterialError
 * naming the bound and the index (never the credential). The registry is
 * process-global; a restart clears it.
 * ---------------------------------------------------------------------------
 *
 * Belt and braces for a credential that was never registered: any `Bearer
 * <token>`, `sk-ant-...` token and JWT is scrubbed regardless. A credential
 * that is neither registered nor in one of those shapes is NOT recognised:
 * the guarantee is "registered credentials, Bearer values, sk-ant tokens and
 * JWTs", not "any secret-looking text".
 */
import { types } from "node:util";

export const REDACTED = "[REDACTED]";
const REDACTED_JWT = "[REDACTED_JWT]";
const BINARY_PLACEHOLDER = "[binary]";
const MAX_DEPTH_PLACEHOLDER = "[max-depth]";
const CIRCULAR_PLACEHOLDER = "[circular]";
const UNREADABLE_PLACEHOLDER = "[unreadable]";
const UNPRINTABLE_PLACEHOLDER = "[unprintable]";
const MASK_PLACEHOLDER = "****";

export const MIN_SECRET_CHARS = 8;
export const MAX_KEY_CHARS = 16_384;
export const MAX_SEGMENTS_PER_SECRET = 16;
export const MAX_REGISTRY_ENTRIES = 4096;
export const MAX_REGISTRY_CHARS = 1_048_576;
export const MAX_LISTED_FAILURES = 10;
export const MASK_MIN_LENGTH = 16;
export const MASK_VISIBLE_CHARS = 4;

// Nesting bound for redactValue: deep enough for any realistic cause chain,
// finite so a hostile structure cannot stall a log call.
const MAX_DEPTH = 16;

// Anything outside visible ASCII separates segments: whitespace, control
// characters (NUL, CR, LF, TAB, DEL) and non-ASCII alike.
const SEGMENT_SEPARATOR = /[^\u0021-\u007e]+/;
const BEARER = /Bearer\s+[^\s,;]+/gi;
const SK_ANT = /sk-ant-[a-zA-Z0-9_-]+/g;
const JWT = /eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g;

/**
 * The functions that route text through the choke point. The call-site
 * routing test (tests/callsite-routing.test.ts) treats a site as routed when
 * it sits inside a call to one of these, and proves each is exported here.
 */
export const CHOKE_POINT_EXPORTS: readonly string[] = [
  "scrub",
  "scrubIfString",
  "redactValue",
  "errorMessage",
  "maskKey",
  "bearerAuthorization",
];

const secrets = new Set<string>();
let registeredChars = 0;
let ordered: string[] = []; // registered values, longest first; rebuilt lazily by scrub
let orderDirty = false;

/** The number of registered strings (a test hook and an operability aid). */
export function registeredSecretCount(): number {
  return secrets.size;
}

/**
 * Registers a secret (and its derived forms: the JSON-escaped form and the
 * separator-delimited segments), all or nothing. Non-strings and the empty
 * string are ignored (true). Returns false, registering nothing, when the
 * registry bound would be exceeded.
 */
export function registerSecret(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) return true;
  if (secrets.has(value)) return true;
  const fresh = new Set<string>();
  const want = (candidate: string): void => {
    if (candidate.length >= MIN_SECRET_CHARS && !secrets.has(candidate)) fresh.add(candidate);
  };
  want(value);
  want(JSON.stringify(value).slice(1, -1));
  let segmentCount = 0;
  for (const segment of value.split(SEGMENT_SEPARATOR)) {
    if (segment.length < MIN_SECRET_CHARS) continue;
    if (segmentCount === MAX_SEGMENTS_PER_SECRET) break;
    segmentCount += 1;
    want(segment);
    want(JSON.stringify(segment).slice(1, -1));
  }
  let freshChars = 0;
  for (const candidate of fresh) freshChars += candidate.length;
  if (secrets.size + fresh.size > MAX_REGISTRY_ENTRIES || registeredChars + freshChars > MAX_REGISTRY_CHARS) return false;
  for (const candidate of fresh) secrets.add(candidate);
  registeredChars += freshChars;
  if (fresh.size > 0) orderDirty = true;
  return true;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return UNPRINTABLE_PLACEHOLDER;
  }
}

/**
 * Replaces every registered secret (longest first), then any Bearer value,
 * sk-ant token and JWT, with a fixed marker. Non-strings are coerced safely.
 */
export function scrub(text: unknown): string {
  let out = textOf(text);
  if (orderDirty) {
    ordered = [...secrets].sort((a, b) => b.length - a.length);
    orderDirty = false;
  }
  for (const secret of ordered) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out
    .replace(BEARER, `Bearer ${REDACTED}`)
    .replace(SK_ANT, REDACTED)
    .replace(JWT, REDACTED_JWT);
}

/**
 * scrub() for a value that may or may not be a string (an upstream error
 * payload's message field): a string is scrubbed, anything else (undefined,
 * a number) is returned unchanged.
 */
export function scrubIfString<T>(value: T): T {
  return (typeof value === "string" ? scrub(value) : value) as T;
}

/**
 * The scrubbed message of a caught value: an Error's message, otherwise the
 * fallback when given, otherwise the value's text. Replaces the repeated
 * `error instanceof Error ? error.message : String(error)` idiom.
 */
export function errorMessage(error: unknown, fallback?: string): string {
  if (error instanceof Error) return scrub(error.message);
  return scrub(fallback !== undefined ? fallback : textOf(error));
}

/**
 * The masked form of a credential for display: `****` for anything shorter
 * than MASK_MIN_LENGTH characters (and for non-string or empty input),
 * otherwise `****...` plus the last MASK_VISIBLE_CHARS characters. Counted and
 * sliced by Unicode code points so a multi-byte character is never split.
 * Never shows a leading character.
 */
export function maskKey(key: unknown): string {
  if (typeof key !== "string") return MASK_PLACEHOLDER;
  const points = Array.from(key);
  if (points.length < MASK_MIN_LENGTH) return MASK_PLACEHOLDER;
  return `${MASK_PLACEHOLDER}...${points.slice(-MASK_VISIBLE_CHARS).join("")}`;
}

function isBinary(value: unknown): boolean {
  return ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value);
}

function readProperty(source: object, key: string | number, depth: number, ancestors: Set<unknown>): unknown {
  let raw: unknown;
  try {
    raw = (source as Record<string | number, unknown>)[key];
  } catch {
    return UNREADABLE_PLACEHOLDER;
  }
  return walk(raw, depth + 1, ancestors);
}

function plainObject(source: object, depth: number, ancestors: Set<unknown>, skip: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (skip.includes(key)) continue;
    out[scrub(key)] = readProperty(source, key, depth, ancestors);
  }
  return out;
}

// An Error becomes a plain object: its own properties are scrubbed copies, so
// JSON.stringify never collapses it to {} and the message/stack/cause chain
// are covered. AggregateError members ride along as `errors`.
function errorObject(err: Error, depth: number, ancestors: Set<unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: readProperty(err, "name", depth, ancestors),
    code: readProperty(err, "code", depth, ancestors),
    message: readProperty(err, "message", depth, ancestors),
    stack: readProperty(err, "stack", depth, ancestors),
    cause: readProperty(err, "cause", depth, ancestors),
  };
  if ("errors" in err) out.errors = readProperty(err, "errors", depth, ancestors);
  return { ...plainObject(err, depth, ancestors, [...Object.keys(out), "errors"]), ...out };
}

function walk(value: unknown, depth: number, ancestors: Set<unknown>): unknown {
  switch (typeof value) {
    case "string":
      return scrub(value);
    case "number":
    case "boolean":
    case "undefined":
      return value;
    case "bigint":
    case "symbol":
      return scrub(textOf(value));
    case "function":
      return "[function]";
    default:
  }
  if (value === null) return null;
  if (depth >= MAX_DEPTH) return MAX_DEPTH_PLACEHOLDER;
  if (isBinary(value)) return BINARY_PLACEHOLDER;
  if (ancestors.has(value)) return CIRCULAR_PLACEHOLDER;
  ancestors.add(value);
  try {
    const object = value as object;
    if (object instanceof Error || types.isNativeError(object)) return errorObject(object as Error, depth, ancestors);
    if (Array.isArray(object)) return object.map((_, index) => readProperty(object, index, depth, ancestors));
    if (object instanceof Map) return [...object].map(([k, v]) => [walk(k, depth + 1, ancestors), walk(v, depth + 1, ancestors)]);
    if (object instanceof Set) return [...object].map((v) => walk(v, depth + 1, ancestors));
    const toJSON = (object as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return walk((toJSON as () => unknown).call(object), depth + 1, ancestors);
    return plainObject(object, depth, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

/**
 * A deep, cycle-safe, depth-bounded, scrubbed copy of a log object (or any
 * value) that is safe to JSON.stringify. Strings and object keys are
 * scrubbed, Errors become plain objects (cause chain and AggregateError
 * members included), binary values become a fixed placeholder. The return
 * type is the input type so a log body keeps its declared shape; at run time
 * an Error inside it is a plain object. Ordinary values never throw; a value
 * whose structure cannot even be enumerated (a hostile Proxy) throws, and the
 * caller must drop the line rather than write it unscrubbed.
 */
export function redactValue<T>(value: T): T {
  return walk(value, 0, new Set()) as T;
}

// --------------------------------------------------------------------------
// Typed refusal of malformed keys
// --------------------------------------------------------------------------

export type KeyShapeReason = "too-long" | "control-character" | "whitespace" | "non-ascii";
export type KeyRefusalReason = KeyShapeReason | "registry-full";

export interface KeyFailure {
  /** Zero-based position of the entry in its source (absent for a single value). */
  readonly index?: number;
  readonly field: string;
  readonly reason: KeyRefusalReason;
}

/**
 * Why a credential's shape is unacceptable, or null when it is acceptable. A
 * credential is visible ASCII only (0x21-0x7E) and at most MAX_KEY_CHARS long.
 * Reason classes in precedence order: too-long; control-character (any
 * character below 0x20 or 0x7F: NUL, CR, LF, TAB, DEL); whitespace (a space);
 * non-ascii (above 0x7E).
 */
export function keyShapeReason(key: string): KeyShapeReason | null {
  if (key.length > MAX_KEY_CHARS) return "too-long";
  if (/[\u0000-\u001f\u007f]/.test(key)) return "control-character";
  if (key.includes(" ")) return "whitespace";
  if (/[^\u0021-\u007e]/.test(key)) return "non-ascii";
  return null;
}

/**
 * Typed refusal of malformed key material. The message names the source, the
 * zero-based entry index, the field and the reason class of every offending
 * entry (at most MAX_LISTED_FAILURES, then a count) and NEVER any key text.
 */
export class KeyMaterialError extends Error {
  readonly source: string;
  readonly failures: readonly KeyFailure[];

  constructor(source: string, failures: readonly KeyFailure[], message: string) {
    super(message);
    this.name = "KeyMaterialError";
    this.source = source;
    this.failures = failures;
    Object.setPrototypeOf(this, KeyMaterialError.prototype);
  }
}

function describeFailure(failure: KeyFailure): string {
  const where = failure.index === undefined ? failure.field : `index ${failure.index} (${failure.field}: ${failure.reason})`;
  return failure.index === undefined ? `${where}: ${failure.reason}` : where;
}

function registryFullError(source: string, failure: KeyFailure): KeyMaterialError {
  return new KeyMaterialError(
    source,
    [failure],
    `${source}: the secret registry cannot take the ${failure.field} of index ${failure.index ?? 0}: it is full `
      + `(limit ${MAX_REGISTRY_ENTRIES} entries / ${MAX_REGISTRY_CHARS} characters). `
      + "Reduce the pool or remove oversized values, then restart the host to clear the registry",
  );
}

export interface KeyMaterialEntry {
  /** Zero-based position of the entry in its source. */
  index: number;
  field: string;
  value: unknown;
}

/**
 * The load-time check. Registers every string value (BEFORE validating, so a
 * rejected key is scrubbed too), then refuses the WHOLE source when any value
 * is malformed: there is no partial pool and no fallback to the other
 * entries. Empty strings and non-strings are ignored (an absent token is the
 * caller's own concern).
 */
export function assertPoolKeyMaterial(source: string, entries: Iterable<KeyMaterialEntry>): void {
  const failures: KeyFailure[] = [];
  for (const entry of entries) {
    if (typeof entry.value !== "string" || entry.value.length === 0) continue;
    if (!registerSecret(entry.value)) {
      throw registryFullError(source, { index: entry.index, field: entry.field, reason: "registry-full" });
    }
    const reason = keyShapeReason(entry.value);
    if (reason !== null) failures.push({ index: entry.index, field: entry.field, reason });
  }
  if (failures.length === 0) return;
  const listed = failures.slice(0, MAX_LISTED_FAILURES).map(describeFailure);
  const more = failures.length - listed.length;
  const detail = more > 0 ? [...listed, `and ${more} more`].join(", ") : listed.join(", ");
  throw new KeyMaterialError(
    source,
    failures,
    `${source}: refused as a whole, malformed key material (never echoed): ${detail}; fix or re-derive the entries`,
  );
}

/**
 * The only way an Authorization header value is built from a credential. The
 * credential is registered first, then its shape is checked, so the host's
 * own header error (which embeds the value on Node) can never be produced
 * for a malformed credential: it is refused here with a typed error naming
 * only the source.
 */
export function bearerAuthorization(token: string, source: string): string {
  if (!registerSecret(token)) {
    throw registryFullError(source, { field: "credential", reason: "registry-full" });
  }
  const reason = keyShapeReason(token);
  if (reason !== null) {
    throw new KeyMaterialError(
      source,
      [{ field: "credential", reason }],
      `${source}: the credential is not a valid Authorization header value (reason: ${reason}); the value is never echoed; re-authenticate the account`,
    );
  }
  return `Bearer ${token}`;
}
