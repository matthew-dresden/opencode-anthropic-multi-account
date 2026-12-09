import { describe, expect, test } from "vitest";
import {
  KeyMaterialError,
  MASK_MIN_LENGTH,
  MASK_VISIBLE_CHARS,
  MAX_KEY_CHARS,
  MAX_LISTED_FAILURES,
  MIN_SECRET_CHARS,
  REDACTED,
  assertPoolKeyMaterial,
  bearerAuthorization,
  errorMessage,
  keyShapeReason,
  maskKey,
  redactValue,
  reconcileSecrets,
  scrub,
} from "../src/redact";
import {
  assertNoKeyIn,
  fabricateKey,
  hostAcceptedMalformedKeyCases,
  malformedKeyCases,
  nestedCauseError,
  randomChars,
  serializeEverything,
} from "./support/key-fixtures";

let ownerCount = 0;
// Each registered value gets its own owner, so one never releases another.
function register(value: string): void {
  ownerCount += 1;
  reconcileSecrets(`redact-test:${ownerCount}`, [value]);
}

const ALL = [...malformedKeyCases(), ...hostAcceptedMalformedKeyCases()];

describe("scrub", () => {
  test.each(ALL.map((c) => [c.label, c] as const))("a registered key and every segment of it are replaced, including the tail after an interior separator: %s", (_label, testCase) => {
    register(testCase.key);
    const text = `before ${testCase.key} middle ${JSON.stringify(testCase.key)} after ${testCase.segments.join(" | ")}`;
    const out = scrub(text);
    assertNoKeyIn("scrub", testCase, out);
    expect(out).toContain(REDACTED);
    expect(out).toContain("before");
    expect(out).toContain("after");
  });

  test("a value shorter than MIN_SECRET_CHARS is never registered (it would garble ordinary text)", () => {
    const short = randomChars(MIN_SECRET_CHARS - 1);
    register(short);
    expect(scrub(`keep ${short} intact`)).toBe(`keep ${short} intact`);
  });

  test("the backstop emits the exact markers [REDACTED], [REDACTED_JWT] and Bearer [REDACTED]", () => {
    const sanitized = scrub("Failed: sk-ant-abc123-xyz eyJheader.eyJpayload.signature Bearer secret-token");
    expect(sanitized).toBe("Failed: [REDACTED] [REDACTED_JWT] Bearer [REDACTED]");
  });

  test("an unregistered Bearer credential, sk-ant token and JWT are still scrubbed (backstop)", () => {
    const token = `sk-ant-oat01-${randomChars(30)}`;
    const jwt = `eyJ${randomChars(10)}.eyJ${randomChars(10)}.${randomChars(10)}`;
    const out = scrub(`h: Bearer ${randomChars(20)} t: ${token} j: ${jwt} bearer ${randomChars(12)}`);
    expect(out).not.toContain(token);
    expect(out).not.toContain(jwt);
    expect(out).not.toMatch(/Bearer\s+[A-Za-z0-9_-]{12}/i);
  });

  test("a non-string input is coerced safely, including one whose toString throws", () => {
    const hostile = { toString() { throw new Error("no"); } };
    expect(scrub(hostile)).toBe("[unprintable]");
    expect(scrub(42)).toBe("42");
  });

  test("a 64 KiB key is scrubbed whole", () => {
    const key = `${randomChars(33 * 1024)}\n${randomChars(33 * 1024)}`;
    expect(key.length).toBeGreaterThanOrEqual(64 * 1024);
    register(key);
    const out = scrub(`failed: ${key}`);
    expect(out).toBe(`failed: ${REDACTED}`);
  });
});

describe("redactValue", () => {
  test.each(malformedKeyCases().map((c) => [c.label, c] as const))("an error with the key in a 3-deep cause chain serializes without any key text (message, stack, cause, JSON): %s", (_label, testCase) => {
    register(testCase.key);
    const error = nestedCauseError(testCase.key);
    const redacted = redactValue(error);
    assertNoKeyIn("redactValue json", testCase, JSON.stringify(redacted));
    // The redacted copy rendered every way a log, an operator or a host might render it.
    assertNoKeyIn("redactValue everything", testCase, serializeEverything(redacted));
    const asRecord = redacted as unknown as { cause: { cause: { message: string; stack: string } } };
    expect(asRecord.cause.cause.message).toContain(REDACTED);
    expect(typeof asRecord.cause.cause.stack).toBe("string");
  });

  test("own properties of an error, keys of an object, map/set members and toJSON results are scrubbed", () => {
    const key = fabricateKey(40);
    register(key);
    const error = Object.assign(new Error("boom"), { detail: key, nested: { [key]: [key] } });
    const out = JSON.stringify(redactValue({ error, map: new Map([[key, key]]), set: new Set([key]), json: { toJSON: () => ({ k: key }) } }));
    expect(out).not.toContain(key);
  });

  test("cycles, excessive depth, binary values and throwing getters do not throw and never leak", () => {
    const key = fabricateKey(40);
    register(key);
    const cyclic: Record<string, unknown> = { key };
    cyclic.self = cyclic;
    let deep: Record<string, unknown> = { key };
    for (let i = 0; i < 50; i += 1) deep = { deep, key };
    const hostile = Object.defineProperty({}, "boom", { enumerable: true, get() { throw new Error(`secret ${key}`); } });
    const out = JSON.stringify(redactValue({ cyclic, deep, hostile, bytes: new Uint8Array([1, 2, 3]) }));
    expect(out).not.toContain(key);
    expect(out).toContain("[circular]");
    expect(out).toContain("[max-depth]");
    expect(out).toContain("[unreadable]");
    expect(out).toContain("[binary]");
  });
});

describe("errorMessage", () => {
  test("returns the scrubbed message of an Error, the scrubbed text of anything else, or the fallback", () => {
    const key = fabricateKey(40);
    register(key);
    expect(errorMessage(new Error(`bad ${key}`))).toBe(`bad ${REDACTED}`);
    expect(errorMessage(`plain ${key}`)).toBe(`plain ${REDACTED}`);
    expect(errorMessage(undefined)).toBe("undefined");
    expect(errorMessage({ weird: true }, "fallback text")).toBe("fallback text");
    expect(errorMessage(new Error("e"), "fallback text")).toBe("e");
  });
});

describe("maskKey", () => {
  test("shows nothing below MASK_MIN_LENGTH and at most the last MASK_VISIBLE_CHARS characters above it, never a prefix", () => {
    expect(MASK_MIN_LENGTH).toBeGreaterThanOrEqual(MASK_VISIBLE_CHARS * 4);
    const below = randomChars(MASK_MIN_LENGTH - 1);
    expect(maskKey(below)).toBe("****");
    const exact = randomChars(MASK_MIN_LENGTH);
    expect(maskKey(exact)).toBe(`****...${exact.slice(-MASK_VISIBLE_CHARS)}`);
    const long = randomChars(200);
    expect(maskKey(long)).toBe(`****...${long.slice(-MASK_VISIBLE_CHARS)}`);
    expect(maskKey(long).includes(long.slice(0, 1) + long.slice(1, 4))).toBe(false);
    expect(maskKey(undefined)).toBe("****");
    expect(maskKey("")).toBe("****");
  });

  test("counts Unicode code points, never splitting a multi-byte character", () => {
    const key = `${"a".repeat(MASK_MIN_LENGTH - 2)}😀😀`;
    expect(Array.from(key)).toHaveLength(MASK_MIN_LENGTH);
    expect(maskKey(key)).toBe(`****...${"a".repeat(MASK_VISIBLE_CHARS - 2)}😀😀`);
  });
});

describe("keyShapeReason", () => {
  test.each([
    ["control-character", `${randomChars(10)}\n${randomChars(10)}`],
    ["control-character", `${randomChars(10)}\u0000${randomChars(10)}`],
    ["control-character", `${randomChars(10)}\u007f${randomChars(10)}`],
    ["whitespace", `${randomChars(10)} ${randomChars(10)}`],
    ["non-ascii", `${randomChars(10)}é${randomChars(10)}`],
    ["too-long", randomChars(MAX_KEY_CHARS + 1)],
  ])("%s", (reason, key) => {
    expect(keyShapeReason(key)).toBe(reason);
  });

  test("a visible-ASCII key up to MAX_KEY_CHARS is acceptable", () => {
    expect(keyShapeReason(randomChars(MAX_KEY_CHARS))).toBeNull();
    expect(keyShapeReason("abc")).toBeNull();
  });
});

describe("bearerAuthorization", () => {
  test("builds the header value for a well-formed token", () => {
    const token = fabricateKey(40);
    expect(bearerAuthorization(token, "test source")).toBe(`Bearer ${token}`);
  });

  test.each(ALL.map((c) => [c.label, c] as const))("refuses a malformed token with a typed error naming the source and never the key: %s", (_label, testCase) => {
    let thrown: unknown;
    try {
      bearerAuthorization(testCase.key, "the test source");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(KeyMaterialError);
    assertNoKeyIn("bearerAuthorization refusal", testCase, serializeEverything(thrown));
    expect((thrown as KeyMaterialError).message).toContain("the test source");
  });
});

describe("assertPoolKeyMaterial", () => {
  test("refuses the whole pool, listing zero-based indices, fields and reason classes only", () => {
    const bad = `${randomChars(20)}\n${randomChars(20)}`;
    const failure = (() => {
      try {
        assertPoolKeyMaterial("pool file /x", [
          { index: 0, field: "accessToken", value: fabricateKey(40) },
          { index: 1, field: "accessToken", value: bad },
          { index: 2, field: "refreshToken", value: `${randomChars(20)} ${randomChars(20)}` },
        ]);
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(failure).toBeInstanceOf(KeyMaterialError);
    const text = serializeEverything(failure);
    expect(text).toContain("pool file /x");
    expect(text).toContain("index 1 (accessToken: control-character)");
    expect(text).toContain("index 2 (refreshToken: whitespace)");
    expect(text).not.toContain("index 0");
    expect(text).not.toContain(bad);
    for (const segment of bad.split("\n")) expect(text).not.toContain(segment);
  });

  test("a rejected key is registered before the refusal, so it is scrubbed everywhere afterwards", () => {
    const bad = `${randomChars(20)}\n${randomChars(20)}`;
    expect(() => assertPoolKeyMaterial("pool", [{ index: 0, field: "accessToken", value: bad }])).toThrow(KeyMaterialError);
    expect(scrub(`x ${bad} y`)).toBe(`x ${REDACTED} y`);
    for (const segment of bad.split("\n")) expect(scrub(segment)).toBe(REDACTED);
  });

  test("the listing is bounded and the rest is counted", () => {
    const entries = Array.from({ length: MAX_LISTED_FAILURES + 5 }, (_, index) => ({ index, field: "accessToken", value: `${randomChars(12)}\n${randomChars(12)}` }));
    let message = "";
    try {
      assertPoolKeyMaterial("pool", entries);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(`index ${MAX_LISTED_FAILURES - 1} (`);
    expect(message).not.toContain(`index ${MAX_LISTED_FAILURES} (`);
    expect(message).toContain("and 5 more");
  });

  test("well-formed entries, empty strings and non-strings pass", () => {
    expect(() => assertPoolKeyMaterial("pool", [
      { index: 0, field: "accessToken", value: fabricateKey(40) },
      { index: 1, field: "accessToken", value: "" },
      { index: 2, field: "accessToken", value: undefined },
    ])).not.toThrow();
  });
});
