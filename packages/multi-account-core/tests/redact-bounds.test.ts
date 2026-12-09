import { describe, expect, test } from "vitest";
import {
  KeyMaterialError,
  MAX_REGISTRY_CHARS,
  MAX_REGISTRY_ENTRIES,
  REDACTED,
  assertPoolKeyMaterial,
  registerSecret,
  registeredSecretCount,
  scrub,
} from "../src/redact";
import { randomChars } from "./support/key-fixtures";

// The registry is process-global and never evicts, so this file (one vitest
// module instance) owns the whole fill-to-the-bound scenario.
describe("the secret registry is bounded and fails closed", () => {
  // First, while the registry is still empty, so the refusal is the character budget's.
  test("the character budget bounds a single oversized value, registering nothing", () => {
    expect(registerSecret(randomChars(MAX_REGISTRY_CHARS + 1))).toBe(false);
    expect(registeredSecretCount()).toBe(0);
  });

  test("never evicts: once full, a new secret is refused whole, and every earlier secret is still scrubbed", () => {
    const first = randomChars(40);
    expect(registerSecret(first)).toBe(true);
    // Each unique secret registers itself and its JSON form only when the
    // two differ; plain alphanumerics register one string each.
    let guard = 0;
    while (registeredSecretCount() < MAX_REGISTRY_ENTRIES) {
      expect(registerSecret(randomChars(40))).toBe(true);
      guard += 1;
      expect(guard).toBeLessThanOrEqual(MAX_REGISTRY_ENTRIES);
    }
    expect(registeredSecretCount()).toBe(MAX_REGISTRY_ENTRIES);

    const refused = randomChars(40);
    expect(registerSecret(refused)).toBe(false);
    expect(registeredSecretCount()).toBe(MAX_REGISTRY_ENTRIES);
    expect(scrub(`x ${refused} y`)).toBe(`x ${refused} y`);
    expect(scrub(`x ${first} y`)).toBe(`x ${REDACTED} y`);
  });

  test("a pool whose key cannot be registered is refused with a typed error naming the bound and the index, never the key", () => {
    const key = randomChars(40);
    let failure: unknown;
    try {
      assertPoolKeyMaterial("pool file /x", [{ index: 3, field: "accessToken", value: key }]);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(KeyMaterialError);
    const message = (failure as Error).message;
    expect(message).toContain("registry");
    expect(message).toContain(String(MAX_REGISTRY_ENTRIES));
    expect(message).toContain("index 3");
    expect(message).not.toContain(key);
  });
});
