// cut-flat-dist.mjs - the flat-distribution cutter of the release flow. The
// flat release tags (v1.0.x, "Flat release tags" in scripts/security/README.md)
// point at orphan commits carrying the flat distribution layout: dist/ with the
// built plugin bundle, the publish-shaped package.json, the package README and
// LICENSE, the two-line .gitignore, and the source tree's .gitleaksignore
// verbatim (the owner-approved finding classes carried forward, exactly as the
// driver's hand cuts carried them). This script assembles that tree from a
// freshly built bundle and cuts the orphan commit the release tag points at;
// the workflow then stages the commit on GitHub and lets the release kit's
// tag-release.mjs create the immutable tag at the ORPHAN sha - never at the
// release commit on main. That split is the flat-tag distribution contract:
// tag-release.mjs --sha accepts any full 40-hex, and this flow resolves the
// orphan commit's sha, not main's.
//
// Two I/O edges: the flat tree write and the git subprocess (a throwaway repo
// under the flat dir, so the commit-tree has no parent by construction - an
// orphan). Typed errors in the house format
// "cut-flat-dist <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: input, version, bundle, git.

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FLAT_GITIGNORE = "node_modules\n.turbo\n";

export class CutFlatDistError extends Error {
  constructor(component, problem, input, remediation) {
    super(`cut-flat-dist ${component}: ${problem}; input=${input}; remediation=${remediation}`);
    this.name = "CutFlatDistError";
    this.component = component;
  }
}

// buildDistManifest - the source package.json's publish-shaped distribution
// form: the release version in, the workspace-only monorepo surface out (the
// private flag, the scripts, the devDependencies, the publishConfig, the files
// allowlist), the workspace:* dependencies dropped (the bundle inlines them -
// only the real runtime deps ship), the engines floor relaxed to the bundle's
// node20 target, and the repository pointed at the distribution repository.
// Pure: the same inputs always yield the same manifest.
export function buildDistManifest({ sourceManifest, version, repo }) {
  if (typeof version !== "string" || SEMVER_PATTERN.test(version) === false) {
    throw new CutFlatDistError(
      "version",
      "the release version is not strict MAJOR.MINOR.PATCH",
      String(version),
      "plan the release with the release kit's conventional-commit machinery; never hand-compose the version",
    );
  }
  if (typeof repo !== "string" || /^[^/]+\/[^/]+$/.test(repo) === false) {
    throw new CutFlatDistError("input", "the repository is not OWNER/REPO", String(repo), "pass --repo \"$GITHUB_REPOSITORY\"");
  }
  const source = sourceManifest ?? {};
  if (source.name !== "opencode-anthropic-multi-account") {
    throw new CutFlatDistError(
      "input",
      "the source manifest is not the opencode-anthropic-multi-account package",
      String(source.name),
      "run this script from the repository root; the source package dir is packages/anthropic-multi-account",
    );
  }
  const dependencies = {};
  for (const [name, range] of Object.entries(source.dependencies ?? {})) {
    if (String(range).startsWith("workspace:")) continue;
    dependencies[name] = range;
  }
  return {
    name: source.name,
    version,
    description: source.description,
    type: "module",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
        default: "./dist/index.js",
      },
    },
    engines: { node: ">=20" },
    sideEffects: source.sideEffects ?? false,
    keywords: source.keywords ?? [],
    author: source.author,
    license: source.license,
    repository: { type: "git", url: `git+https://github.com/${repo}.git` },
    dependencies,
  };
}

function runGit(flatDir, args, { env = {} } = {}) {
  const result = spawnSync("git", args, {
    cwd: flatDir,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new CutFlatDistError(
      "git",
      `git ${args[0]} failed: ${(result.stderr ?? result.stdout ?? "").trim()}`,
      args.join(" "),
      "run on a runner with git on PATH; the throwaway repo under the flat dir needs no configuration beyond the author identity",
    );
  }
  return (result.stdout ?? "").trim();
}

// cutOrphanCommit - the orphan: a throwaway git repo under the flat dir, every
// flat file staged, and commit-tree with no parent - the commit has no history
// by construction. The author and committer identities ride the GIT_AUTHOR_*
// / GIT_COMMITTER_* environments (the workflow derives them from the
// RELEASE_BOT_LOGIN repo variable, never a hard-coded identity).
export function cutOrphanCommit({ flatDir, message, authorName, authorEmail }) {
  if (!authorName || !authorEmail) {
    throw new CutFlatDistError(
      "input",
      "the commit identity is missing",
      `GIT_AUTHOR_NAME=${authorName ? "(set)" : "(empty)"} GIT_AUTHOR_EMAIL=${authorEmail ? "(set)" : "(empty)"}`,
      "derive the identity from the RELEASE_BOT_LOGIN repo variable and export GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL",
    );
  }
  const identity = {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
  };
  rmSync(join(flatDir, ".git"), { recursive: true, force: true });
  runGit(flatDir, ["init", "-q"]);
  runGit(flatDir, ["add", "-A"]);
  const tree = runGit(flatDir, ["write-tree"]);
  const sha = runGit(flatDir, ["commit-tree", tree, "-m", message], { env: identity });
  if (/^[0-9a-f]{40}$/.test(sha) === false) {
    throw new CutFlatDistError("git", "commit-tree did not return a full 40-hex commit sha", sha, "run on git >= 2.30; inspect the flat dir's throwaway repo");
  }
  const parents = runGit(flatDir, ["rev-list", "--parents", "-n", "1", sha]).split(" ");
  if (parents.length !== 1) {
    throw new CutFlatDistError("git", "the cut commit is not an orphan (it carries parents)", parents.slice(1).join(" "), "the flat distribution commit must stay parentless; report this as a release-flow defect");
  }
  return sha;
}

// assembleFlatTree - the flat layout, exactly the driver's carried-forward
// shape: dist/index.js + dist/index.d.ts from the freshly built bundle (both
// must exist - a partial build refuses loudly), the package README and
// LICENSE, the two-line .gitignore, the source tree's .gitleaksignore
// verbatim, and the distribution package.json. The release version must
// agree with the root package.json version ledger (the flat release line's
// ledger the release PR bumps) - a hand-pushed release commit whose subject
// names a version the ledger does not carry refuses here instead of cutting
// a distribution that disagrees with the recorded version. Returns the
// orphan commit sha.
export function assembleFlatTree({
  repoRoot,
  flatDir,
  version,
  repo,
  message,
  authorName,
  authorEmail,
}) {
  const ledger = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  if (ledger?.version !== version) {
    throw new CutFlatDistError(
      "version",
      "the release version does not match the root package.json version ledger",
      `release=${version} ledger=${ledger?.version}`,
      "the release PR bumps the ledger; a release commit must never name a version the ledger does not carry - land the ledger bump first, never hand-edit versions",
    );
  }
  const packageDir = join(repoRoot, "packages", "anthropic-multi-account");
  const sourceManifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const manifest = buildDistManifest({ sourceManifest, version, repo });

  rmSync(flatDir, { recursive: true, force: true });
  mkdirSync(join(flatDir, "dist"), { recursive: true });
  for (const name of ["index.js", "index.d.ts"]) {
    const built = join(packageDir, "dist", name);
    if (existsSync(built) === false) {
      throw new CutFlatDistError(
        "bundle",
        `the built bundle is missing dist/${name}`,
        built,
        "build the plugin package (pnpm --filter opencode-anthropic-multi-account... build) before cutting the flat distribution",
      );
    }
    copyFileSync(built, join(flatDir, "dist", name));
  }
  for (const name of ["README.md", "LICENSE"]) {
    copyFileSync(join(packageDir, name), join(flatDir, name));
  }
  copyFileSync(join(repoRoot, ".gitleaksignore"), join(flatDir, ".gitleaksignore"));
  writeFileSync(join(flatDir, ".gitignore"), FLAT_GITIGNORE);
  writeFileSync(join(flatDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  return cutOrphanCommit({ flatDir, message, authorName, authorEmail });
}

// the CLI: --version, --tag, --source-sha, --repo, --output (GITHUB_OUTPUT).
// The flat dir and the identities ride environments (FLAT_DIST_DIR,
// GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL);
// nothing is hard-coded.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1];
  };
  try {
    const version = value("--version");
    const tag = value("--tag");
    const sourceSha = value("--source-sha");
    const repo = value("--repo");
    const output = value("--output");
    const repoRoot = resolve(value("--repo-root") ?? process.cwd());
    const flatDir = resolve(process.env.FLAT_DIST_DIR ?? join(process.env.RUNNER_TEMP ?? repoRoot, "flat-dist"));
    const authorName = process.env.GIT_AUTHOR_NAME;
    const authorEmail = process.env.GIT_AUTHOR_EMAIL;
    if (version === undefined || tag === undefined || sourceSha === undefined || repo === undefined) {
      throw new CutFlatDistError("input", "a required argument is missing", "(arguments)", "pass --version, --tag, --source-sha and --repo \"$GITHUB_REPOSITORY\"");
    }
    if (/^[0-9a-f]{40}$/.test(sourceSha) === false) {
      throw new CutFlatDistError("input", "the source sha is not a full 40-hex commit sha", String(sourceSha), "pass the release commit's full sha (github.sha)");
    }
    const message = [
      `chore(release): the flat ${tag} distribution`,
      "",
      `Automated orphan distribution commit cut by the release flow from the`,
      `release commit ${sourceSha} of ${repo}. The dist bundle is the built`,
      `opencode-anthropic-multi-account plugin; the manifest carries the`,
      `release version and the carried-forward owner-approved gitleaks`,
      `classes (.gitleaksignore, verbatim from the source tree).`,
      "",
    ].join("\n");
    const orphanSha = assembleFlatTree({ repoRoot, flatDir, version, repo, message, authorName, authorEmail });
    process.stdout.write(`${orphanSha}\n`);
    if (output !== undefined) {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(output, `orphan-sha=${orphanSha}\nflat-dir=${flatDir}\n`);
    }
  } catch (error) {
    const line = error instanceof CutFlatDistError ? error.message : `cut-flat-dist input: ${error.message}; input=(see the script header); remediation=pass --version, --tag, --source-sha and --repo`;
    process.stderr.write(`${line}\n`);
    process.exit(1);
  }
}
