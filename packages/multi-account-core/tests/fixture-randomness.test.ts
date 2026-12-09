import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { randomChars } from "./support/key-fixtures";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

describe("fabricated test keys are drawn without modulo bias", () => {
  test("randomChars yields the requested length, characters from the alphabet, the full alphabet in a 64 KiB sample, and differs between two draws", () => {
    const sample = randomChars(64 * 1024);
    expect(sample).toHaveLength(64 * 1024);
    expect([...sample].every((char) => ALPHABET.includes(char))).toBe(true);
    expect(new Set(sample).size).toBe(ALPHABET.length);
    expect(randomChars(48)).not.toBe(randomChars(48));
    expect(randomChars(0)).toBe("");
  });

  test("the files under multi-account-core/tests and anthropic-multi-account/tests do not match what the heuristic below flags (Math.random; % applied to random bytes, in two textual forms)", () => {
    const testsDir = join(import.meta.dirname);
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") && entry.name !== "fixture-randomness.test.ts") files.push(full);
      }
    };
    walk(testsDir);
    walk(join(testsDir, "..", "..", "anthropic-multi-account", "tests"));
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.filter((file) => {
      const source = readFileSync(file, "utf-8");
      const usesRandomBytes = /randomBytes|getRandomValues/.test(source);
      return /Math\.random\(/.test(source) || (usesRandomBytes && /\]\s*\)?\s*%|\)\s*%\s*[A-Za-z_.]+\.length/.test(source));
    });
    expect(offenders.map((file) => file.slice(testsDir.length))).toEqual([]);
  });
});
