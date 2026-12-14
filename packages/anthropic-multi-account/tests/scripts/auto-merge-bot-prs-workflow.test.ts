import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workflowPath = join(packageRoot, "../../.github/workflows/auto-merge-bot-prs.yml");
const workflow = readFileSync(workflowPath, "utf8");

/** The workflow text with comment lines stripped, so assertions cannot pass on a comment. */
const code = workflow
  .split("\n")
  .filter((line) => !line.trim().startsWith("#"))
  .join("\n");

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

/**
 * Pins the bot auto-merge plane's shape (AzDO #3115): the plane rides pull_request behind the
 * unforgeable dependabot author gate and a draft refusal, keeps the fetch-metadata non-major
 * policy and the --auto-only merge command, and raises the Dependabot read-only token through
 * the permissions block. The silent regression class this pins is the 2026-12-02 platform
 * block on pull_request_target in public repositories: a blocked run dies as a zero-job
 * startup_failure, which left this plane dead on every pull request - including Dependabot
 * ones - until the trigger was swapped.
 */
describe("auto-merge bot PRs workflow rides pull_request behind the dependabot gate", () => {
  test("the workflow file exists", () => {
    expect(code).not.toBe("");
  });

  test("never uses pull_request_target (platform-blocked for public repos since 2026-12-02)", () => {
    expect(code).not.toContain("pull_request_target");
  });

  test("never uses workflow_run", () => {
    expect(code).not.toContain("workflow_run");
  });

  test("triggers on pull_request with the original types", () => {
    expect(code).toMatch(/^ {2}pull_request:\n {4}types: \[opened, reopened, synchronize, ready_for_review\]$/m);
  });

  test("is a no-op unless the pull request's author is dependabot[bot] (unforgeable author identity)", () => {
    const jobBlock = sliceBlock(code, /^ {2}auto-merge:/, 2);
    expect(jobBlock).toContain("github.event.pull_request.user.login == 'dependabot[bot]'");
    expect(code).not.toMatch(/startsWith\(github\.event\.pull_request\.head\.ref/);
  });

  test("refuses drafts: auto-merge never arms on a draft", () => {
    const jobBlock = sliceBlock(code, /^ {2}auto-merge:/, 2);
    expect(jobBlock).toContain("github.event.pull_request.draft == false");
  });

  test("raises the Dependabot read-only token through the permissions block", () => {
    expect(sliceBlock(code, /^permissions:/, 0)).toBe(
      "permissions:\n  contents: write\n  pull-requests: write\n",
    );
  });

  test("keeps the fetch-metadata non-major policy (the qualifying rule is unchanged)", () => {
    expect(code).toContain("dependabot/fetch-metadata@v3.1.0");
    const enableBlock = sliceBlock(code, /^ {6}- name: Enable native auto-merge$/, 6);
    expect(enableBlock).toContain("steps.dep_meta.outputs.update-type != 'version-update:semver-major'");
  });

  test("the merge command stays --auto --squash with branch deletion (never a bare merge)", () => {
    expect(code).toContain("gh pr merge \"$PR\" --repo \"${{ github.repository }}\" --auto --squash --delete-branch");
  });

  test("performs no checkout (gh API only, no pull-request-controlled code on a privileged token)", () => {
    expect(code).not.toMatch(/uses: actions\/checkout/);
  });
});
