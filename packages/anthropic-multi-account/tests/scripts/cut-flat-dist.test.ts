import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

import {
  assembleFlatTree,
  buildDistManifest,
  CutFlatDistError,
  cutOrphanCommit,
} from "../../scripts/cut-flat-dist.mjs";

const SOURCE_MANIFEST = {
  name: "opencode-anthropic-multi-account",
  private: true,
  version: "0.3.67",
  description: "OpenCode plugin for Anthropic multi-account management with automatic rate limit switching",
  main: "./dist/index.js",
  type: "module",
  types: "./dist/index.d.ts",
  exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" } },
  scripts: { build: "tsup" },
  engines: { node: "^22.22.2 || ^24.15.0 || >=26.0.0" },
  sideEffects: false,
  keywords: ["opencode", "plugin", "anthropic"],
  author: "yuka",
  license: "MIT",
  repository: { type: "git", url: "https://github.com/other-yuka/kyoli-gam.git", directory: "packages/anthropic-multi-account" },
  dependencies: {
    "@opencode-ai/plugin": "^1.18.25",
    "opencode-multi-account-core": "workspace:*",
    valibot: "^1.4.2",
  },
  devDependencies: { typescript: "^6.0.3" },
  publishConfig: { registry: "https://registry.npmjs.org", access: "public" },
  files: ["dist", "package.json", "README.md", "LICENSE"],
};

const AUTHOR = { GIT_AUTHOR_NAME: "flat-release[bot]", GIT_AUTHOR_EMAIL: "flat-release[bot]@users.noreply.github.com" };

const scratchDirs: string[] = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "cut-flat-dist-"));
  scratchDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

function git(dir: string, args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

describe("buildDistManifest", () => {
  test("carries the release version and drops the monorepo-only surface", () => {
    const manifest = buildDistManifest({ sourceManifest: SOURCE_MANIFEST, version: "1.0.9", repo: "matthew-dresden/opencode-anthropic-multi-account" });
    expect(manifest.version).toBe("1.0.9");
    expect(manifest.name).toBe("opencode-anthropic-multi-account");
    expect(manifest).not.toHaveProperty("private");
    expect(manifest).not.toHaveProperty("scripts");
    expect(manifest).not.toHaveProperty("devDependencies");
    expect(manifest).not.toHaveProperty("publishConfig");
    expect(manifest).not.toHaveProperty("files");
    expect(manifest.engines).toEqual({ node: ">=20" });
    expect(manifest.repository).toEqual({
      type: "git",
      url: "git+https://github.com/matthew-dresden/opencode-anthropic-multi-account.git",
    });
  });

  test("drops workspace:* dependencies (the bundle inlines them) and keeps real runtime deps", () => {
    const manifest = buildDistManifest({ sourceManifest: SOURCE_MANIFEST, version: "1.0.9", repo: "matthew-dresden/opencode-anthropic-multi-account" });
    expect(manifest.dependencies).toEqual({
      "@opencode-ai/plugin": "^1.18.25",
      valibot: "^1.4.2",
    });
  });

  test("refuses a non-strict version, a foreign package, and a malformed repo", () => {
    expect(() => buildDistManifest({ sourceManifest: SOURCE_MANIFEST, version: "v1.0", repo: "o/r" })).toThrow(CutFlatDistError);
    expect(() => buildDistManifest({ sourceManifest: { name: "other" }, version: "1.0.9", repo: "o/r" })).toThrow(CutFlatDistError);
    expect(() => buildDistManifest({ sourceManifest: SOURCE_MANIFEST, version: "1.0.9", repo: "not-a-repo" })).toThrow(CutFlatDistError);
  });
});

describe("assembleFlatTree", () => {
  function fixtureRepo() {
    const repoRoot = scratch();
    const packageDir = join(repoRoot, "packages", "anthropic-multi-account");
    mkdirSync(join(packageDir, "dist"), { recursive: true });
    writeFileSync(join(packageDir, "package.json"), `${JSON.stringify(SOURCE_MANIFEST, null, 2)}\n`);
    writeFileSync(join(packageDir, "dist", "index.js"), "export default {}\n");
    writeFileSync(join(packageDir, "dist", "index.d.ts"), "export {}\n");
    writeFileSync(join(packageDir, "README.md"), "# opencode-anthropic-multi-account\n");
    writeFileSync(join(packageDir, "LICENSE"), "MIT\n");
    writeFileSync(join(repoRoot, ".gitleaksignore"), "# carried forward\n");
    writeFileSync(join(repoRoot, "package.json"), `${JSON.stringify({ name: "kyoli-gam-monorepo", private: true, version: "1.0.9" }, null, 2)}\n`);
    return repoRoot;
  }

  const MESSAGE = [
    "chore(release): the flat v1.0.9 distribution",
    "",
    "Automated orphan distribution commit.",
    "",
  ].join("\n");

  test("lays out the flat tree and cuts a parentless orphan commit", () => {
    const repoRoot = fixtureRepo();
    const flatDir = join(repoRoot, "flat");
    const sha = assembleFlatTree({
      repoRoot,
      flatDir,
      version: "1.0.9",
      repo: "matthew-dresden/opencode-anthropic-multi-account",
      message: MESSAGE,
      authorName: AUTHOR.GIT_AUTHOR_NAME,
      authorEmail: AUTHOR.GIT_AUTHOR_EMAIL,
    });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const parents = git(flatDir, ["rev-list", "--parents", "-n", "1", sha]).split(" ");
    expect(parents).toHaveLength(1);
    expect(readFileSync(join(flatDir, "dist", "index.js"), "utf8")).toBe("export default {}\n");
    expect(readFileSync(join(flatDir, "dist", "index.d.ts"), "utf8")).toBe("export {}\n");
    expect(readFileSync(join(flatDir, "README.md"), "utf8")).toBe("# opencode-anthropic-multi-account\n");
    expect(readFileSync(join(flatDir, "LICENSE"), "utf8")).toBe("MIT\n");
    expect(readFileSync(join(flatDir, ".gitignore"), "utf8")).toBe("node_modules\n.turbo\n");
    expect(readFileSync(join(flatDir, ".gitleaksignore"), "utf8")).toBe("# carried forward\n");
    const manifest = JSON.parse(readFileSync(join(flatDir, "package.json"), "utf8"));
    expect(manifest.version).toBe("1.0.9");
    expect(manifest).not.toHaveProperty("private");
  });

  test("the cut commit carries the author identity it was given", () => {
    const repoRoot = fixtureRepo();
    const flatDir = join(repoRoot, "flat");
    const sha = assembleFlatTree({
      repoRoot,
      flatDir,
      version: "1.0.9",
      repo: "matthew-dresden/opencode-anthropic-multi-account",
      message: MESSAGE,
      authorName: AUTHOR.GIT_AUTHOR_NAME,
      authorEmail: AUTHOR.GIT_AUTHOR_EMAIL,
    });
    expect(git(flatDir, ["log", "-1", "--format=%an <%ae>", sha])).toBe(
      `${AUTHOR.GIT_AUTHOR_NAME} <${AUTHOR.GIT_AUTHOR_EMAIL}>`,
    );
  });

  test("refuses a partial bundle (missing dist/index.d.ts) instead of shipping it", () => {
    const repoRoot = fixtureRepo();
    rmSync(join(repoRoot, "packages", "anthropic-multi-account", "dist", "index.d.ts"));
    expect(() =>
      assembleFlatTree({
        repoRoot,
        flatDir: join(repoRoot, "flat"),
        version: "1.0.9",
        repo: "matthew-dresden/opencode-anthropic-multi-account",
        message: MESSAGE,
        authorName: AUTHOR.GIT_AUTHOR_NAME,
        authorEmail: AUTHOR.GIT_AUTHOR_EMAIL,
      }),
    ).toThrow(CutFlatDistError);
  });

  test("refuses a release version that disagrees with the root package.json ledger", () => {
    const repoRoot = fixtureRepo();
    expect(() =>
      assembleFlatTree({
        repoRoot,
        flatDir: join(repoRoot, "flat"),
        version: "2.0.0",
        repo: "matthew-dresden/opencode-anthropic-multi-account",
        message: MESSAGE,
        authorName: AUTHOR.GIT_AUTHOR_NAME,
        authorEmail: AUTHOR.GIT_AUTHOR_EMAIL,
      }),
    ).toThrow(/version ledger/);
  });

  test("refuses to cut without a commit identity", () => {
    const repoRoot = fixtureRepo();
    expect(() =>
      assembleFlatTree({
        repoRoot,
        flatDir: join(repoRoot, "flat"),
        version: "1.0.9",
        repo: "matthew-dresden/opencode-anthropic-multi-account",
        message: MESSAGE,
        authorName: "",
        authorEmail: "",
      }),
    ).toThrow(CutFlatDistError);
  });
});

describe("cutOrphanCommit", () => {
  const MESSAGE = [
    "chore(release): the flat v1.0.9 distribution",
    "",
    "Automated orphan distribution commit.",
    "",
  ].join("\n");

  test("is deterministic in content and independent of the host repo's config", () => {
    const repoRoot = fixtureRepo();
    const flatDirA = join(repoRoot, "flat-a");
    const flatDirB = join(repoRoot, "flat-b");
    const args = {
      version: "1.0.9",
      repo: "matthew-dresden/opencode-anthropic-multi-account",
      message: MESSAGE,
      authorName: AUTHOR.GIT_AUTHOR_NAME,
      authorEmail: AUTHOR.GIT_AUTHOR_EMAIL,
    };
    const shaA = assembleFlatTree({ repoRoot, flatDir: flatDirA, ...args });
    const shaB = assembleFlatTree({ repoRoot, flatDir: flatDirB, ...args });
    // Same tree + same message + same author dates default to the wall clock,
    // so the shas are only byte-identical within one second - the content is
    // what must agree: the trees and the commit messages.
    expect(git(flatDirA, ["show", "-s", "--format=%T %B", shaA])).toBe(git(flatDirB, ["show", "-s", "--format=%T %B", shaB]));
  });

  function fixtureRepo() {
    const repoRoot = scratch();
    const packageDir = join(repoRoot, "packages", "anthropic-multi-account");
    mkdirSync(join(packageDir, "dist"), { recursive: true });
    writeFileSync(join(packageDir, "package.json"), `${JSON.stringify(SOURCE_MANIFEST, null, 2)}\n`);
    writeFileSync(join(packageDir, "dist", "index.js"), "export default {}\n");
    writeFileSync(join(packageDir, "dist", "index.d.ts"), "export {}\n");
    writeFileSync(join(packageDir, "README.md"), "# readme\n");
    writeFileSync(join(packageDir, "LICENSE"), "MIT\n");
    writeFileSync(join(repoRoot, ".gitleaksignore"), "\n");
    writeFileSync(join(repoRoot, "package.json"), `${JSON.stringify({ name: "kyoli-gam-monorepo", private: true, version: "1.0.9" }, null, 2)}\n`);
    return repoRoot;
  }
});
