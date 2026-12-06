import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = resolve(packageRoot, "../..");

const codeownersPath = join(repoRoot, ".github/CODEOWNERS");
const templatePath = join(repoRoot, ".github/PULL_REQUEST_TEMPLATE.md");

/** The one account that owns every path in this repository. */
const owner = "@matthew-dresden";

/** Paths whose changes must always route to the owner through an explicit CODEOWNERS rule. */
const guardedPaths = [
  "/.github/",
  "/.gitleaks.toml",
  "/.gitleaks-baseline.json",
  "/.gitleaksignore",
  "/githooks/",
  "/scripts/security/",
  "/package.json",
  "/pnpm-lock.yaml",
];

const fillInLabels = ["Head sha:", "CI run (exact head):", "Panel started:", "Judge session ids:"];

interface Rule {
  pattern: string;
  owners: string[];
}

function parseCodeowners(): Rule[] {
  return readFileSync(codeownersPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [pattern = "", ...owners] = line.split(/\s+/);
      return { pattern, owners };
    });
}

/** Normalizes a CODEOWNERS pattern to the repo-relative path it names. */
function repoRelative(pattern: string): string {
  return pattern.replace(/^\//, "").replace(/\/$/, "");
}

describe("CODEOWNERS routes every path, and the guarded baseline paths explicitly, to the owner", () => {
  test("the file exists", () => {
    expect(existsSync(codeownersPath)).toBe(true);
  });

  test("every rule has a pattern and at least one owner, and the only owner is the repository owner", () => {
    const rules = parseCodeowners();
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule.owners.length, `rule "${rule.pattern}" has no owner`).toBeGreaterThan(0);
      expect(
        rule.owners.filter((candidate) => candidate !== owner),
        `rule "${rule.pattern}" names an owner other than ${owner}`,
      ).toEqual([]);
    }
  });

  test("a default rule for * exists", () => {
    expect(parseCodeowners().filter((rule) => rule.pattern === "*")).toHaveLength(1);
  });

  test.each(guardedPaths)("guarded path %s has an explicit rule", (guarded) => {
    expect(parseCodeowners().map((rule) => rule.pattern)).toContain(guarded);
  });

  test("every explicit rule names a path that exists in the repository", () => {
    const missing = parseCodeowners()
      .filter((rule) => rule.pattern !== "*")
      .filter((rule) => !existsSync(join(repoRoot, repoRelative(rule.pattern))))
      .map((rule) => rule.pattern);
    expect(missing).toEqual([]);
  });
});

describe("pull request template carries the verdict gate", () => {
  const template = existsSync(templatePath) ? readFileSync(templatePath, "utf8") : "";

  test("the file exists", () => {
    expect(existsSync(templatePath)).toBe(true);
  });

  test.each(["## Summary", "## Verification", "## Changes manifest", "## Verdict gate"])(
    "has the %s section",
    (heading) => {
      expect(template).toContain(heading);
    },
  );

  test("states that the PR stays draft until all five judge verdicts cover the current head", () => {
    expect(template).toMatch(/draft/i);
    for (const judge of ["code", "test", "doc", "security", "changes-manifest"]) {
      expect(template.toLowerCase()).toContain(judge);
    }
    expect(template).toMatch(/current head/i);
  });

  test("states that any new commit voids prior verdicts", () => {
    expect(template).toMatch(/new commit voids/i);
  });

  test("states that a merge needs a registered verdict-marker approval plus green required checks, never green CI alone", () => {
    expect(template).toMatch(/verdict-marker approval/i);
    expect(template).toMatch(/authorized actor/i);
    expect(template).toMatch(/required checks/i);
    expect(template).toMatch(/never green CI alone/i);
    expect(template).toContain("the repository's declared verdict-marker registry");
  });

  test.each(fillInLabels)("has the fill-in label %s", (label) => {
    expect(template).toContain(label);
  });

  test("does not invent a marker syntax", () => {
    expect(template).not.toBe("");
    expect(template).not.toContain("<!--");
  });
});
