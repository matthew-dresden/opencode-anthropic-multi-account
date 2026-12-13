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
  "/pnpm-workspace.yaml",
  "/turbo.json",
  "/.changeset/",
  "/scripts/",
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

/** Returns the body of the `## heading` section up to the next `## ` heading. */
function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start === -1) return "";
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

/** Returns the checklist item (first line plus indented continuation lines) matching `opener`. */
function bullet(block: string, opener: RegExp): string {
  const lines = block.split("\n");
  const start = lines.findIndex((line) => opener.test(line));
  if (start === -1) return "";
  const end = lines.findIndex((line, index) => index > start && !/^\s+\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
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

  test("the default rule for * exists once and is the first rule, because the last match wins", () => {
    const rules = parseCodeowners();
    expect(rules.filter((rule) => rule.pattern === "*")).toHaveLength(1);
    expect(rules[0]?.pattern).toBe("*");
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
  /** Read per test, unconditionally, so a missing template fails with a clear ENOENT. */
  const readTemplate = () => readFileSync(templatePath, "utf8");

  test("the file exists", () => {
    expect(existsSync(templatePath)).toBe(true);
  });

  test.each(["## Summary", "## Verification", "## Changes manifest", "## Verdict gate"])(
    "has the %s section",
    (heading) => {
      expect(readTemplate()).toContain(heading);
    },
  );

  test.each(["code", "test", "doc", "security", "changes-manifest"])(
    "the stays-draft item of the Verdict gate names the %s judge",
    (judge) => {
      const draftItem = bullet(section(readTemplate(), "Verdict gate"), /stays draft/i);
      expect(draftItem).not.toBe("");
      expect(draftItem).toMatch(new RegExp(`(?<![\\w-])${judge}(?![\\w-])`, "i"));
    },
  );

  test("the stays-draft item says all five verdicts must cover the current head", () => {
    const draftItem = bullet(section(readTemplate(), "Verdict gate"), /stays draft/i);
    expect(draftItem).toMatch(/\bdraft\b/i);
    expect(draftItem).toMatch(/all five/i);
    expect(draftItem).toMatch(/current head/i);
  });

  test("states that any new commit voids prior verdicts", () => {
    expect(readTemplate()).toMatch(/new commit voids/i);
  });

  test("states that a merge needs a registered verdict-marker approval plus green required checks, never green CI alone", () => {
    expect(readTemplate()).toMatch(/verdict-marker approval/i);
    expect(readTemplate()).toMatch(/authorized actor/i);
    expect(readTemplate()).toMatch(/required checks/i);
    expect(readTemplate()).toMatch(/never green CI alone/i);
    expect(readTemplate()).toContain("the repository's declared verdict-marker registry");
  });

  test.each(fillInLabels)("has the fill-in label %s", (label) => {
    expect(readTemplate()).toContain(label);
  });

  test("does not invent a marker syntax", () => {
    const template = readTemplate();
    expect(template).not.toBe("");
    expect(template).not.toContain("<!--");
  });
});

describe("README documents the repository controls without overstating them", () => {
  const readmeSection = () =>
    section(readFileSync(join(repoRoot, "README.md"), "utf8"), "Repository controls");

  test("has a Repository controls section", () => {
    expect(readmeSection()).not.toBe("");
  });

  test.each(guardedPaths)("lists the guarded path %s", (guarded) => {
    expect(readmeSection()).toContain(`\`${guarded.replace(/^\//, "")}\``);
  });

  test("says CODEOWNERS blocks a merge only when branch protection requires code-owner review", () => {
    const text = readmeSection();
    expect(text).toContain("Require review from Code Owners");
    expect(text).toMatch(/branch protection/i);
  });

  test("does not claim the baseline can only change by reviewed pull request", () => {
    expect(readmeSection()).not.toMatch(/may only change by reviewed pull request/i);
  });

  test("names the full path of this test file", () => {
    expect(readmeSection()).toContain(
      "packages/anthropic-multi-account/tests/scripts/repo-controls.test.ts",
    );
  });

  test("says the required checks are configured in the repository's branch protection settings", () => {
    expect(readmeSection()).toMatch(/configured in the repository's branch protection \(settings\)/);
  });
});

describe("the verdict gate caller's required-checks input", () => {
  const gateChecks = () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8");
    const match = /^ *required-checks: "([^"]+)"/m.exec(text);
    expect(match).toBeTruthy();
    return match![1]!.split(",").map((name) => name.trim()).filter((name) => name !== "");
  };

  test("stays exactly the branch-protection list the README documents as required", () => {
    expect(gateChecks()).toEqual([
      "typecheck",
      "test",
      "build",
      "build-node-matrix (20)",
      "build-node-matrix (22)",
      "build-node-matrix (24)",
      "actionlint",
      "analyze",
      "gitleaks secret scan (new findings)",
    ]);
  });

  test("covers every required check the README documents", () => {
    const text = readFileSync(join(repoRoot, "README.md"), "utf8");
    const bullet = text.split("\n").find((line) => line.includes("**Required checks on `main`**")) ?? "";
    expect(bullet).not.toBe("");
    const documented = [...bullet.matchAll(/`([^`]+)`/g)]
      .map((entry) => entry[1] ?? "")
      .filter((name) => !name.endsWith(".yml") && !name.startsWith(".github/") && name !== "main");
    for (const name of documented) expect(gateChecks()).toContain(name);
  });

  test("comment re-runs stay guarded to pull-request comments", () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8");
    expect(text.includes("github.event.issue.pull_request != null")).toBe(true);
  });
});
