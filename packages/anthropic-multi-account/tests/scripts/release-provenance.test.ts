import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const packageRoot = join(import.meta.dirname, "../..");
const repoRoot = join(packageRoot, "../..");
const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const trioManifests = ["anthropic-multi-account", "codex-multi-account", "multi-account-core"].map((name) =>
  JSON.parse(readFileSync(join(packageRoot, "..", name, "package.json"), "utf8")),
);

/**
 * Release provenance under the flat release flow (AzDO #2976): the changesets
 * machinery is retired, the release kit's flow owns the release, and the
 * git-tag-distributed fixed trio stays private so npm publish stays off the
 * table. The workflow's own shape (kit pin equality across the three kit
 * checkouts, the flat-tag orphan-commit contract, the canary publish gate) is
 * pinned by the stdlib caller-shape test at tests/release-caller.test.mjs -
 * kept there, not here, so the two suites do not re-assert the same file.
 */
describe("Release provenance", () => {
  test("the root package.json is the flat release line's private version ledger", () => {
    expect(rootPackage.private).toBe(true);
    expect(rootPackage.version).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
    expect(rootPackage.devDependencies).not.toHaveProperty("@changesets/cli");
    expect(rootPackage.devDependencies).not.toHaveProperty("@changesets/changelog-github");
    for (const script of Object.keys(rootPackage.scripts ?? {})) {
      expect(script).not.toMatch(/^changeset/);
    }
  });

  test("keeps the git-tag-distributed fixed trio private so npm publish stays off the table", () => {
    expect(trioManifests).toEqual([
      expect.objectContaining({ name: "opencode-anthropic-multi-account", private: true }),
      expect.objectContaining({ name: "opencode-codex-multi-account", private: true }),
      expect.objectContaining({ name: "opencode-multi-account-core", private: true }),
    ]);
  });
});
