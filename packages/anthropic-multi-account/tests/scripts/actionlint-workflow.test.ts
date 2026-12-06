import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = readFileSync(
  join(packageRoot, "../../.github/workflows/actionlint.yml"),
  "utf8",
);

/** Branch protection on main requires a check with exactly this name. */
const requiredCheckName = "actionlint";

/**
 * Returns the block opened by `header` (a line at `indent` spaces) up to, but excluding, the
 * next line at the same or lesser indentation that starts a new key.
 */
function sliceBlock(text: string, header: RegExp, indent: number): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => header.test(line));
  if (start === -1) return "";
  const sibling = new RegExp(`^ {0,${indent}}[^\\s#]`);
  const end = lines.findIndex((line, index) => index > start && sibling.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

const pullRequestBlock = sliceBlock(workflow, /^ {2}pull_request:/, 2);
const jobBlock = sliceBlock(workflow, new RegExp(`^ {2}${requiredCheckName}:`), 2);

describe("actionlint workflow reports the required check on every pull request", () => {
  test("has a pull_request trigger", () => {
    expect(sliceBlock(workflow, /^on:/, 0)).toMatch(/^ {2}pull_request:/m);
    expect(pullRequestBlock).not.toBe("");
  });

  test("pull_request is a bare trigger with no path, branch, or type filters", () => {
    const filters = pullRequestBlock
      .split("\n")
      .filter((line) => /^\s*(paths|paths-ignore|branches|branches-ignore|types)\s*:/.test(line));
    expect(filters).toEqual([]);
  });

  test("does not use pull_request_target", () => {
    expect(workflow).not.toContain("pull_request_target");
  });

  test("has read-only contents permissions and no write permission", () => {
    expect(sliceBlock(workflow, /^permissions:/, 0)).toBe("permissions:\n  contents: read\n");
    expect(workflow).not.toMatch(/:\s*write\b/);
  });

  test("job id equals the required check name and is never renamed or skipped", () => {
    expect(jobBlock).not.toBe("");
    expect(jobBlock).not.toMatch(/^ {4}name:/m);
    expect(jobBlock).not.toMatch(/^ {4}if:/m);
  });

  test("documents that a path filter must not return on a required check", () => {
    const comments = workflow.split("\n").filter((line) => /^\s*#/.test(line));
    expect(comments.join("\n")).toContain("required check");
  });
});
