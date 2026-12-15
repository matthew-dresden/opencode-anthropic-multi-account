// open-release-pr.mjs - THIS repository's range-bounded release-PR arm, the
// flat-tag distribution contract's missing half. The kit's own release-PR arm
// (release-pr.mjs at the pinned sha) bounds its commit range by walking the
// base branch until the latest release tag's COMMIT sha appears - and this
// repository's flat release tags point at parentless ORPHAN dist commits
// unreachable from main, so that walk can never terminate here (it either
// outruns the walk cap or ranks main's whole dirty history and refuses). This
// caller arm keeps the SAME kit machinery - the pinned modules do the
// release-commit parse, the conventional-commit ranking tables, the version
// bump, the content build, the branch publishing and the PR listing - and
// replaces ONLY the range bound:
//
//   - the anchor is the MOST RECENT release commit's subject on main
//     (chore(release): vX.Y.Z), always present once the first flat release
//     exists; the range is the commits between the branch head and it;
//   - non-conventional subjects inside the range are SKIPPED (counted in the
//     plan, never ranked): this repository has no PR-title gate, so one stray
//     subject must not red the release flow - the house grammar still decides
//     the bump through the kit's own parser;
//   - no anchor on main means no release PR, ever (typed structured skip):
//     the FIRST flat release is cut by hand - one chore(release): vX.Y.Z
//     ledger-bump pull request, whose merge triggers the flat-release arm -
//     and every release after it is automated.
//
// The kit modules are imported from the pinned checkout (the --kit-dir the
// workflow hands this script) and the whole kit surface is injectable, so
// the tests exercise the real control flow over fakes without network.
// Typed errors in the house format
// "open-release-pr <component>: <problem>; input=<input>; remediation=<remediation>".

import { pathToFileURL } from "node:url";

const BUMP_RANK = { patch: 1, minor: 2, major: 3 };
const SHA_PATTERN = /^[0-9a-f]{40}$/;

export class OpenReleasePrError extends Error {
  constructor(component, problem, input, remediation) {
    super(`open-release-pr ${component}: ${problem}; input=${input}; remediation=${remediation}`);
    this.name = "OpenReleasePrError";
    this.component = component;
  }
}

// firstLine - the commit subject: everything before the first newline.
const firstLine = (subject) => String(subject ?? "").split("\n")[0];

// parseReleaseSubject - the kit's release-commit parser over ONE subject; a
// parse failure is an ANSWER (not a release commit), never a throw: the walk
// must survive arbitrary history to find the anchor.
function parseReleaseSubject(kit, tagPrefix, subject) {
  try {
    return kit.parseReleaseCommit({ title: firstLine(subject), tagPrefix });
  } catch {
    return { isRelease: false };
  }
}

// findAnchorAndRange - the pure range bound. Subjects arrive
// reverse-chronological (the branch head first); everything BEFORE the first
// release-commit subject is the open range, that subject is the anchor, and
// everything after it is released history. No release-commit subject means
// no anchor: the range is dead and the arm must skip (the first flat release
// is cut by hand).
export function findAnchorAndRange({ subjects, tagPrefix }, kit) {
  if (!Array.isArray(subjects)) {
    throw new OpenReleasePrError("input", "subjects is not an array", String(subjects), "pass the base branch's commit subjects, head first");
  }
  const range = [];
  let anchor = null;
  for (const subject of subjects) {
    const line = firstLine(subject);
    const parsed = parseReleaseSubject(kit, tagPrefix, line);
    if (anchor === null && parsed.isRelease) {
      anchor = { tag: parsed.tag, version: parsed.version, subject: line };
      continue;
    }
    if (anchor === null) range.push(line);
  }
  return { anchor, range };
}

// rankBump - the kit's ranking tables over the bounded range. Non-conventional
// and malformed subjects are skipped and counted (no PR-title gate in this
// repository); the bump is the HIGHEST across the conventional subjects (a
// fix merged after a feat must not pull the release down).
export function rankBump({ subjects }, kit) {
  let bump = null;
  let skipped = 0;
  let ranked = 0;
  for (const subject of subjects ?? []) {
    let parsed;
    try {
      parsed = kit.parseConventionalCommit(firstLine(subject));
    } catch {
      skipped += 1;
      continue;
    }
    if (!parsed.valid || parsed.bump === null) {
      skipped += 1;
      continue;
    }
    ranked += 1;
    if (bump === null || BUMP_RANK[parsed.bump] > BUMP_RANK[bump]) bump = parsed.bump;
  }
  return { bump, skipped, ranked };
}

// planBoundedRelease - the pure plan over the bounded range (the caller
// gates the release-commit case before calling). Mirrors the kit's
// planRelease contract with the skip-don't-refuse range semantics documented
// in the header.
export function planBoundedRelease({ currentVersion, tagPrefix, anchor, range }, kit) {
  kit.checkTagPrefix(tagPrefix);
  if (anchor === null) return { action: "skip", reason: "no-anchor" };
  const { bump, skipped, ranked } = rankBump({ subjects: range }, kit);
  if (bump === null) return { action: "skip", reason: "no-commits", skipped };
  const nextVersion = kit.bumpVersion(currentVersion, bump);
  return { action: "plan", bump, nextVersion, tag: `${tagPrefix}${nextVersion}`, anchorTag: anchor.tag, skipped, ranked };
}

// loadKit - the pinned kit modules, imported from the checkout the workflow
// hands over (never a registry, never a branch). One dynamic import point;
// every consumer takes the modules as a parameter so tests inject fakes.
export async function loadKit(kitDir) {
  const mod = (name) => import(pathToFileURL(`${kitDir}/${name}`).href);
  const [githubApi, releaseBranch, releaseNotes, releasePr, releaseCommit, conventionalCommit] = await Promise.all([
    mod("github-api.mjs"),
    mod("release-branch.mjs"),
    mod("release-notes.mjs"),
    mod("release-pr.mjs"),
    mod("release-commit.mjs"),
    mod("conventional-commit.mjs"),
  ]);
  return {
    callApi: githubApi.callApi,
    contentsFile: githubApi.contentsFile,
    PER_PAGE: githubApi.PER_PAGE,
    MAX_PAGES: githubApi.MAX_PAGES,
    publishReleaseBranch: releaseBranch.publishReleaseBranch,
    fetchMergedPullRequests: releaseNotes.fetchMergedPullRequests,
    buildReleasePrContents: releasePr.buildReleasePrContents,
    releasePrBody: releasePr.releasePrBody,
    parseReleaseCommit: releaseCommit.parseReleaseCommit,
    parseConventionalCommit: conventionalCommit.parseConventionalCommit,
    bumpVersion: conventionalCommit.bumpVersion,
    parseVersion: conventionalCommit.parseVersion,
    checkTagPrefix: conventionalCommit.checkTagPrefix,
  };
}

// runOpenReleasePr - the orchestrator. Returns one structured result:
//   { action: "skip-release-commit" }
//   { action: "skip-no-anchor", walked }
//   { action: "skip-no-commits", skipped, walked }
//   { action: "pr-exists", branch, tag, nextVersion, prNumber, prUrl }
//   { action: "pr-created", branch, tag, nextVersion, prNumber, prUrl }
export async function runOpenReleasePr({
  repo,
  title,
  tagPrefix,
  branchPrefix,
  baseBranch,
  date,
  token,
  kit,
  fetchImpl = globalThis.fetch,
}) {
  const makeError = (component, problem, input, remediation) => new OpenReleasePrError(component, problem, input, remediation);
  const get = (path, what, options = {}) => kit.callApi({ repo, path, what, method: options.method, body: options.body, token, fetchImpl, makeError: (component, problem, input, remediation) => makeError(`api:${component}`, problem, input, remediation) });

  // configuration refuses before anything else (the kit's own validators)
  kit.checkTagPrefix(tagPrefix);
  if (typeof branchPrefix !== "string" || branchPrefix === "" || branchPrefix.endsWith("/") === false) {
    throw new OpenReleasePrError("branch-prefix", "the release branch prefix must be non-empty and end in /", String(branchPrefix ?? null), "pass the scope's declared prefix, e.g. release/");
  }
  if (typeof repo !== "string" || repo.split("/").length !== 2 || repo.split("/").some((part) => part === "")) {
    throw new OpenReleasePrError("input", "the repository is not OWNER/REPO", String(repo), "pass --repo \"$GITHUB_REPOSITORY\"");
  }

  // The gate runs twice by design: the workflow's plan step gates the job,
  // and the orchestrator refuses to double-release even if wired wrong.
  if (parseReleaseSubject(kit, tagPrefix, title).isRelease) return { action: "skip-release-commit" };

  // 1. the base branch's head commit (the release is measured against it)
  const baseRef = await get(`/git/ref/heads/${baseBranch}`, "base-branch read");
  const baseSha = baseRef?.object?.sha;
  if (typeof baseSha !== "string" || SHA_PATTERN.test(baseSha) === false) {
    throw new OpenReleasePrError("api", "the base branch ref does not name a commit sha", baseBranch, "check the base branch name and the repository, then re-run");
  }

  // 2. the bounded walk: subjects head-first until the first release-commit
  // subject (the anchor). The flat tags cannot bound this walk (orphan
  // anchors, unreachable from main) - the release commits on main can.
  const range = [];
  let anchor = null;
  let walked = 0;
  for (let page = 1; ; page += 1) {
    const commits = await get(`/commits?sha=${baseBranch}&per_page=${kit.PER_PAGE}&page=${page}`, "commits");
    if (!Array.isArray(commits) || commits.length === 0) break;
    for (const entry of commits) {
      walked += 1;
      const subject = firstLine(entry?.commit?.message);
      const parsed = parseReleaseSubject(kit, tagPrefix, subject);
      if (parsed.isRelease) {
        anchor = { tag: parsed.tag, version: parsed.version, subject };
        break;
      }
      range.push(subject);
    }
    if (anchor !== null) break;
    if (commits.length < kit.PER_PAGE) break;
    if (page === kit.MAX_PAGES) {
      throw new OpenReleasePrError("api", `the commit listing did not reach a release-commit anchor within ${kit.MAX_PAGES} pages`, baseBranch, "the listing outran the walk cap; cut the first flat release by hand so the anchor exists, then re-run - never truncate");
    }
  }
  if (anchor === null) return { action: "skip-no-anchor", walked };

  // 3. the ledger: the root package.json's version IS the flat line's
  // current version (the release PR bumps it).
  const contentsRead = (path) => kit.contentsFile({ repo, path, ref: baseSha, token, fetchImpl, makeError: (component, problem, input, remediation) => makeError(`api:${component}`, problem, input, remediation) });
  const packageJson = await contentsRead("package.json");
  if (packageJson === null) {
    throw new OpenReleasePrError("version-file", "package.json does not exist on the base branch", "package.json", "the estate repos release through package.json's version; a repository without one is not a release-kit caller");
  }
  let currentVersion;
  try {
    currentVersion = kit.parseVersion(String(JSON.parse(packageJson)?.version)).join(".");
  } catch {
    throw new OpenReleasePrError("version-file", "the version ledger is not a strict semver version", "(the file's content)", "the release pipeline owns package.json; repair it in a reviewed change, never in the release PR");
  }

  // 4. the plan over the bounded range (skip-don't-refuse ranking)
  const plan = planBoundedRelease({ currentVersion, tagPrefix, anchor, range }, kit);
  if (plan.action === "skip") {
    if (plan.reason === "no-commits") return { action: "skip-no-commits", skipped: plan.skipped, walked };
    return { action: "skip-no-anchor", walked };
  }

  // 5. the release content (the bumped ledger and the house changelog
  // block), built by the pinned kit modules
  const changelog = await contentsRead("CHANGELOG.md");
  const entries = await kit.fetchMergedPullRequests({ repo, sinceTag: anchor.tag, token, fetchImpl });
  const files = kit.buildReleasePrContents({ currentPackageJson: packageJson, currentChangelog: changelog, version: plan.nextVersion, date, entries });

  // 6. publish the release branch (created once, fast-forwarded, never moved)
  const branch = `${branchPrefix}${plan.tag}`;
  await kit.publishReleaseBranch({ repo, branch, baseSha, message: `chore(release): ${plan.tag}`, files: Object.entries(files).map(([path, content]) => ({ path, content })), token, fetchImpl });

  // 7. open the PR when none is open for this branch (an open PR for the
  // branch IS the release; the create-time 422 race surfaces as the API's
  // own typed refusal, never a silent second PR)
  const owner = repo.split("/")[0];
  const open = await get(`/pulls?state=open&base=${baseBranch}&head=${owner}:${branch}`, "open-pull-requests read");
  const existing = Array.isArray(open) ? open[0] : null;
  if (existing !== null && existing !== undefined) {
    return { action: "pr-exists", branch, tag: plan.tag, nextVersion: plan.nextVersion, prNumber: existing.number, prUrl: existing.html_url ?? null };
  }
  const body = kit.releasePrBody({ plan, sinceTag: anchor.tag, entries });
  const created = await get("/pulls", "pull-request create", { method: "POST", body: { title: `chore(release): ${plan.tag}`, head: branch, base: baseBranch, body } });
  return { action: "pr-created", branch, tag: plan.tag, nextVersion: plan.nextVersion, prNumber: created?.number ?? null, prUrl: created?.html_url ?? null };
}

// the CLI: --repo, --title, --tag-prefix, --branch-prefix, --base-branch,
// --date, --kit-dir, --output (GITHUB_OUTPUT). The token rides the
// RELEASE_KIT_TOKEN environment (never an argv).
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1];
  };
  try {
    const repo = value("--repo");
    const title = value("--title");
    const tagPrefix = value("--tag-prefix");
    const branchPrefix = value("--branch-prefix");
    const baseBranch = value("--base-branch");
    const date = value("--date");
    const kitDir = value("--kit-dir");
    const output = value("--output");
    const token = process.env.RELEASE_KIT_TOKEN;
    if (repo === undefined || title === undefined || tagPrefix === undefined || branchPrefix === undefined || baseBranch === undefined || date === undefined || kitDir === undefined) {
      throw new OpenReleasePrError("input", "a required argument is missing", "(arguments)", "pass --repo, --title, --tag-prefix, --branch-prefix, --base-branch, --date and --kit-dir (the pinned kit checkout)");
    }
    if (!token) {
      throw new OpenReleasePrError("token", "the RELEASE_KIT_TOKEN environment is empty (the branch publish and the PR ride the API)", "(the RELEASE_KIT_TOKEN environment)", "export RELEASE_KIT_TOKEN from the minted App token (contents write, pull requests write)");
    }
    const kit = await loadKit(kitDir);
    const result = await runOpenReleasePr({ repo, title, tagPrefix, branchPrefix, baseBranch, date, token, kit });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (output !== undefined) {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(output, `action=${result.action}\ntag=${result.tag ?? ""}\nnext_version=${result.nextVersion ?? ""}\npr_number=${result.prNumber ?? ""}\npr_url=${result.prUrl ?? ""}\n`);
    }
  } catch (error) {
    const line = error instanceof OpenReleasePrError ? error.message : `open-release-pr input: ${error.message}; input=(see the script header); remediation=pass the required arguments and RELEASE_KIT_TOKEN`;
    process.stderr.write(`${line}\n`);
    process.exit(1);
  }
}
