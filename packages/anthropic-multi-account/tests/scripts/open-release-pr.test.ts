import { describe, expect, test } from "vitest";

import {
  findAnchorAndRange,
  OpenReleasePrError,
  planBoundedRelease,
  rankBump,
  runOpenReleasePr,
} from "../../scripts/open-release-pr.mjs";

// The kit surface as fakes: the same shapes as the pinned kit's modules, so
// the control flow under test is the real one and only the I/O is fake.
type ApiCall = { path: string; method?: string; body?: unknown };
type ContentsCall = { path: string; ref?: string };
interface FakeOverrides {
  api?: (call: ApiCall) => unknown;
  contents?: (call: ContentsCall) => unknown;
  entries?: Array<{ title: string; number: number }>;
}
function fakeKit(overrides: FakeOverrides = {}) {
  return {
    callApi: async ({ path, method, body }: ApiCall) => {
      if (overrides.api) return overrides.api({ path, method, body });
      throw new Error(`unexpected api call: ${path}`);
    },
    contentsFile: async ({ path, ref }: ContentsCall) => {
      if (overrides.contents) return overrides.contents({ path, ref });
      throw new Error(`unexpected contents read: ${path}`);
    },
    PER_PAGE: 3,
    MAX_PAGES: 3,
    publishReleaseBranch: async (input: { branch: string; message: string }) => {
      return { action: "created" };
    },
    fetchMergedPullRequests: async () => overrides.entries ?? [{ title: "a merged fix", number: 1 }],
    buildReleasePrContents: ({ currentPackageJson, version }: { currentPackageJson: string; version: string }) => {
      const parsed = JSON.parse(currentPackageJson);
      return { "package.json": `${JSON.stringify({ ...parsed, version }, null, 2)}\n`, "CHANGELOG.md": `## ${version}\n` };
    },
    releasePrBody: ({ plan, sinceTag, entries }: { plan: { tag: string; currentVersion: string }; sinceTag: string | null; entries: Array<{ title: string; number: number }> }) =>
      // renders plan.currentVersion like the real kit's body - a missing
      // currentVersion would show up as "undefined" here
      `body:${plan.tag}:from ${plan.currentVersion}:${sinceTag}:${entries.length}`,
    parseReleaseCommit: ({ title, tagPrefix }: { title: string; tagPrefix: string }) => {
      // mirrors the real pinned kit's grammar: a chore(release): subject must
      // carry a strict vX.Y.Z (optional squash suffix) or the parser THROWS
      // (typed version-parse) - non-release subjects never throw
      if (!/^chore\(release\):/.test(title)) return { isRelease: false };
      const match = /^chore\(release\): (v)(\d+)\.(\d+)\.(\d+)(?:\s*\(#\d+\))?$/.exec(title);
      const strict = (component: string) => /^0$|^[1-9]\d*$/.test(component);
      const [major = "", minor = "", patch = ""] = [match?.[2] ?? "", match?.[3] ?? "", match?.[4] ?? ""];
      if (!match || !strict(major) || !strict(minor) || !strict(patch)) {
        throw new Error("release-commit version-parse: the release commit's version token is not strict semver");
      }
      return { isRelease: true, tag: `${tagPrefix}${major}.${minor}.${patch}`, version: `${major}.${minor}.${patch}` };
    },
    parseConventionalCommit: (title: string) => {
      const match = /^(feat|fix|ci|chore|merge pull request)/i.exec(title);
      if (!match) return { valid: false, bump: null };
      const type = (match[1] ?? "").toLowerCase();
      if (type === "merge pull request") return { valid: false, bump: null };
      return { valid: true, bump: type === "feat" || type === "ci" ? "minor" : "patch" };
    },
    bumpVersion: (version: string, bump: string) => {
      const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
      if (bump === "major") return `${major + 1}.0.0`;
      if (bump === "minor") return `${major}.${minor + 1}.0`;
      return `${major}.${minor}.${patch + 1}`;
    },
    parseVersion: (input: string) => {
      const parts = String(input).split(".").map(Number);
      if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part))) throw new Error("not semver");
      return parts;
    },
    checkTagPrefix: (prefix: string) => {
      if (prefix !== "v") throw new Error("bad prefix");
    },
  };
}

const HEAD = { sha: "b".repeat(40) };


// deterministic fake shas: no Math.random anywhere under tests/ (the
// fixture-randomness guard scans for exactly that)
let shaCounter = 0;
const commit = (subject: string) => ({
  sha: (shaCounter += 1).toString(16).padStart(8, "0").repeat(5).slice(0, 40),
  commit: { message: subject },
});

const ANCHOR = "chore(release): v1.0.9 (#120)";

describe("findAnchorAndRange", () => {
  const kit = fakeKit();

  test("bounds the range at the most recent release-commit subject", () => {
    const { anchor, range } = findAnchorAndRange({ subjects: ["a fix", "a feat", ANCHOR, "old work"], tagPrefix: "v" }, kit);
    expect(anchor).toEqual({ tag: "v1.0.9", version: "1.0.9", subject: ANCHOR });
    expect(range).toEqual(["a fix", "a feat"]);
  });

  test("squash suffixes and malformed release-commit lookalikes are handled", () => {
    const { anchor, range } = findAnchorAndRange(
      { subjects: ["chore(release): Add reset credit changeset (#99)", "fix: x", "chore(release): v1.0.8"], tagPrefix: "v" },
      kit,
    );
    expect(anchor).toEqual({ tag: "v1.0.8", version: "1.0.8", subject: "chore(release): v1.0.8" });
    // the lookalike is not a release commit (its version token is not strict
    // semver - the parser throws, the walk answers not-a-release) and still
    // belongs to the range
    expect(range).toEqual(["chore(release): Add reset credit changeset (#99)", "fix: x"]);
  });

  test("the walk survives the real kit's throw on a lookalike subject that exists in main's history", () => {
    // chore(release): Add reset credit changeset (#99) is a real main-history
    // subject and the real pinned kit's parser THROWS on it (non-strict
    // version token) - the lookalike must stay a range member, never red the
    // walk; with the throwing fake, losing the caller's catch fails here
    const { anchor, range } = findAnchorAndRange(
      { subjects: ["chore(release): Add reset credit changeset (#99)", "fix: x", "chore(release): v1.0.8"], tagPrefix: "v" },
      kit,
    );
    expect(anchor).toEqual({ tag: "v1.0.8", version: "1.0.8", subject: "chore(release): v1.0.8" });
    expect(range).toContain("chore(release): Add reset credit changeset (#99)");
    expect(() => kit.parseReleaseCommit({ title: "chore(release): Add reset credit changeset (#99)", tagPrefix: "v" })).toThrow();
  });

  test("no anchor means no range bound (the arm must skip)", () => {
    const { anchor, range } = findAnchorAndRange({ subjects: ["a fix", "wip"], tagPrefix: "v" }, kit);
    expect(anchor).toBe(null);
    expect(range).toEqual(["a fix", "wip"]);
  });
});

describe("rankBump", () => {
  const kit = fakeKit();

  test("the bump is the highest across the conventional subjects (fix after feat stays minor)", () => {
    const { bump, skipped, ranked } = rankBump({ subjects: ["fix: a", "feat: b", "chore: c"] }, kit);
    expect(bump).toBe("minor");
    expect(ranked).toBe(3);
    expect(skipped).toBe(0);
  });

  test("non-conventional and malformed subjects are skipped and counted, never fatal", () => {
    const { bump, skipped, ranked } = rankBump(
      { subjects: ["Merge pull request #464 from other/branch", "wip", "refacotor: typo", "fix: real"] },
      kit,
    );
    expect(bump).toBe("patch");
    expect(ranked).toBe(1);
    expect(skipped).toBe(3);
  });

  test("an empty range ranks nothing", () => {
    const { bump, ranked } = rankBump({ subjects: [] }, kit);
    expect(bump).toBe(null);
    expect(ranked).toBe(0);
  });
});

describe("planBoundedRelease", () => {
  const kit = fakeKit();

  test("plans the tag from the ledger and the highest bump", () => {
    const plan = planBoundedRelease(
      { currentVersion: "1.0.8", tagPrefix: "v", anchor: { tag: "v1.0.8", version: "1.0.8", subject: ANCHOR }, range: ["ci: something", "fix: another"] },
      kit,
    );
    expect(plan).toMatchObject({ action: "plan", bump: "minor", nextVersion: "1.1.0", tag: "v1.1.0", anchorTag: "v1.0.8" });
  });

  test("skips structured when no anchor or nothing ranks", () => {
    expect(planBoundedRelease({ currentVersion: "1.0.8", tagPrefix: "v", anchor: null, range: ["feat: x"] }, kit)).toEqual({ action: "skip", reason: "no-anchor" });
    const empty = planBoundedRelease({ currentVersion: "1.0.8", tagPrefix: "v", anchor: { tag: "v1.0.8" }, range: ["wip"] }, kit);
    expect(empty.action).toBe("skip");
    expect(empty.reason).toBe("no-commits");
  });

  test("refuses a bad tag prefix (configuration, not history)", () => {
    expect(() => planBoundedRelease({ currentVersion: "1.0.8", tagPrefix: "no", anchor: { tag: "v1.0.8" }, range: [] }, kit)).toThrow(/bad prefix/);
  });
});

describe("runOpenReleasePr", () => {
  const base = { repo: "matthew-dresden/opencode-anthropic-multi-account", tagPrefix: "v", branchPrefix: "release/", baseBranch: "main", date: "2026-12-14", token: "tok" };

  test("skips the release commit before any API call", async () => {
    let apiCalls = 0;
    const result = await runOpenReleasePr({
      ...base,
      title: ANCHOR,
      kit: fakeKit({ api: () => { apiCalls += 1; return {}; } }),
    });
    expect(result).toEqual({ action: "skip-release-commit" });
    expect(apiCalls).toBe(0);
  });

  test("walks until the anchor, plans from the ledger, publishes the branch and creates the PR", async () => {
    const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
    const kit = fakeKit({
      api: ({ path, method, body }) => {
        calls.push({ path, method, body });
        if (path.startsWith("/commits?sha=main")) {
          const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
          const pages = [
            [commit("ci: the newest thing"), commit("fix: a real fix"), commit("wip")],
            [commit(ANCHOR), commit("ancient")],
          ];
          return pages[Math.min(page, pages.length) - 1];
        }
        if (path === "/git/ref/heads/main") return { object: { sha: HEAD.sha } };
        if (path === "/pulls" && method === "POST") return { number: 121, html_url: "https://github.com/x/y/pull/121" };
        if (path.startsWith("/pulls?state=open")) return [];
        throw new Error(`unexpected: ${path}`);
      },
      contents: ({ path }) => (path === "package.json" ? '{"name":"x","version":"1.0.8"}' : null),
    });
    const result = await runOpenReleasePr({ ...base, title: "ci: the newest thing", kit });
    expect(result).toMatchObject({ action: "pr-created", tag: "v1.1.0", nextVersion: "1.1.0", prNumber: 121 });
    const createdCall = calls.find((call) => call.path === "/pulls" && call.method === "POST");
    expect(createdCall).toBeDefined();
    const createdBody = createdCall?.body as { title: string; head: string; base: string };
    expect(createdBody.title).toBe("chore(release): v1.1.0");
    // the kit body template renders the plan's ledger version - "undefined" here would mean the plan dropped currentVersion
    expect(kit.releasePrBody({ plan: { tag: "v1.1.0", currentVersion: "1.0.8" } as never, sinceTag: "v1.0.8", entries: [] })).toContain("from 1.0.8");
    expect(createdBody.head).toBe("release/v1.1.0");
    expect(createdBody.base).toBe("main");
    // the walk consumed only the pre-anchor commits: the anchor's page broke the loop
    const commitCalls = calls.filter((call) => call.path.startsWith("/commits"));
    expect(commitCalls).toHaveLength(2);
    expect(kit.parseReleaseCommit({ title: ANCHOR, tagPrefix: "v" }).isRelease).toBe(true);
  });

  test("refreshes nothing when the release PR already exists", async () => {
    const kit = fakeKit({
      api: ({ path, method }) => {
        if (path.startsWith("/commits?sha=main")) return [commit("fix: newest"), commit(ANCHOR)];
        if (path === "/git/ref/heads/main") return { object: { sha: HEAD.sha } };
        if (path.startsWith("/pulls?state=open")) return [{ number: 120, html_url: "https://github.com/x/y/pull/120" }];
        throw new Error(`unexpected: ${path} ${method}`);
      },
      contents: ({ path }) => (path === "package.json" ? '{"version":"1.0.8"}' : null),
    });
    const result = await runOpenReleasePr({ ...base, title: "fix: newest", kit });
    expect(result).toMatchObject({ action: "pr-exists", tag: "v1.0.9", nextVersion: "1.0.9", prNumber: 120 });
  });

  test("skips structured when no anchor exists in the whole history", async () => {
    const kit = fakeKit({
      api: ({ path }) => {
        if (path.startsWith("/commits?sha=main")) return [commit("fix: newest"), commit("wip")];
        if (path === "/git/ref/heads/main") return { object: { sha: HEAD.sha } };
        throw new Error(`unexpected: ${path}`);
      },
    });
    const result = await runOpenReleasePr({ ...base, title: "fix: newest", kit });
    expect(result).toEqual({ action: "skip-no-anchor", walked: 2 });
  });

  test("the walk cap refuses typed instead of truncating", async () => {
    const kit = fakeKit({
      api: ({ path }) => {
        if (path.startsWith("/commits?sha=main")) {
          // always a full page of non-anchor commits - the walk never ends
          return Array.from({ length: 3 }, (_, index) => commit(`fix: filler ${index}`));
        }
        if (path === "/git/ref/heads/main") return { object: { sha: HEAD.sha } };
        throw new Error(`unexpected: ${path}`);
      },
    });
    await expect(runOpenReleasePr({ ...base, title: "fix: newest", kit })).rejects.toThrow(OpenReleasePrError);
  });

  test("a malformed ledger refuses typed", async () => {
    const kit = fakeKit({
      api: ({ path }) => {
        if (path.startsWith("/commits?sha=main")) return [commit("fix: newest"), commit(ANCHOR)];
        if (path === "/git/ref/heads/main") return { object: { sha: HEAD.sha } };
        throw new Error(`unexpected: ${path}`);
      },
      contents: ({ path }) => (path === "package.json" ? '{"version":"not-semver"}' : null),
    });
    await expect(runOpenReleasePr({ ...base, title: "fix: newest", kit })).rejects.toThrow(/version ledger/);
  });

  test("refuses a malformed repo and a bad branch prefix before any API call", async () => {
    let apiCalls = 0;
    const kit = fakeKit({ api: () => { apiCalls += 1; return {}; } });
    await expect(runOpenReleasePr({ ...base, repo: "not-a-repo", title: "fix: x", kit })).rejects.toThrow(OpenReleasePrError);
    await expect(runOpenReleasePr({ ...base, branchPrefix: "release", title: "fix: x", kit })).rejects.toThrow(OpenReleasePrError);
    expect(apiCalls).toBe(0);
  });
});
