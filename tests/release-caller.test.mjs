// The Release workflow's shape: the kit's release automation on SHA-pinned
// kit checkouts PLUS this repository's flat-tag distribution contract (the
// estate's one exception). Plain file assertions (no mocks, no dependencies -
// node:test and node:assert only): each test reads the real committed files,
// so an unpinned or divergent kit checkout, a widened secret surface, a
// push-triggered publish path, a tag pointed at main instead of the orphan
// dist commit, or a resurrected changeset fails here.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const callerPath = join(repoRoot, ".github", "workflows", "release.yml")
const text = readFileSync(callerPath, "utf8")

// The kit pin: the one full 40-hex sha every kit checkout in this workflow
// must carry (the estate's pin discipline - the caller's arms move together
// or the shape test fails loud).
const KIT_PIN = /^          ref: ([0-9a-f]{40})$/gm

describe("the Release workflow (the kit's release automation, SHA-pinned)", () => {
  test("every kit checkout is at the same pinned 40-hex sha (three arms, one pin)", () => {
    const refs = [...text.matchAll(KIT_PIN)].map((match) => match[1])
    assert.ok(refs.length >= 3, `the release-plan, release-pr and flat-release arms must each check out the kit (found ${refs.length} pin refs)`)
    for (const ref of refs) {
      assert.match(ref, /^[0-9a-f]{40}$/, "every kit checkout ref must be a full 40-hex sha")
      assert.equal(ref, refs[0], "every kit checkout ref must be the SAME literal sha - the arms move together")
    }
  })

  test("passes only the named App secrets (never secrets: inherit)", () => {
    const secretRefs = [...text.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1])
    assert.deepEqual(
      [...new Set(secretRefs)].sort(),
      ["GH_APP_ID", "GH_APP_PRIVATE_KEY", "GITHUB_TOKEN"],
      "the only secrets in the workflow are the two named App secrets and the workflow token",
    )
    assert.ok(!text.includes("secrets: inherit"), "secrets: inherit is banned")
    const mintEnvWires = [...text.matchAll(/^          (GH_APP_ID|GH_APP_PRIVATE_KEY): \$\{\{ secrets\.(GH_APP_ID|GH_APP_PRIVATE_KEY) \}\}$/gm)].map((m) => m[1])
    assert.ok(mintEnvWires.length >= 4, "both mint steps wire both App credentials through env (GH_APP_ID + GH_APP_PRIVATE_KEY)")
    assert.ok(!text.includes("app-id:"), "the retired action's app-id input spelling must stay gone (the mint rides env, never with: inputs)")
  })

  test("the App-token mint is the committed fail-closed script (never the third-party action)", () => {
    // The third-party action signs the raw secret STRING as the JWT's iss
    // claim; GitHub answered production run 49436184283 with 401 "'Issuer'
    // claim ('iss') must be an Integer". The committed mint coerces the app
    // id fail-closed (a non-numeric id type-refuses), so the wire iss is
    // always an integer.
    assert.ok(!text.includes("actions/create-github-app-token"), "the create-github-app-token action is superseded - it must never mint in this workflow again")
    const mintBlocks = [...text.matchAll(/node packages\/anthropic-multi-account\/scripts\/mint-app-token\.mjs \\\n            --repo "\$GITHUB_REPOSITORY" \\\n            --permissions "[a-z=,-]+" \\\n            --output "\$\{GITHUB_OUTPUT\}"/g)]
    assert.equal(mintBlocks.length, 2, "both mint steps (release-pr and flat-release) run the committed mint script and hand the token over through the GITHUB_OUTPUT file")
    const tokenConsumers = [...text.matchAll(/steps\.app-token\.outputs\.token/g)]
    assert.ok(tokenConsumers.length >= 6, "the arms consume the minted token through the same step output contract")
  })

  test("triggers on push to main and workflow_dispatch, with permissions: {}", () => {
    assert.match(text, /^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n\npermissions: \{\}$/m)
  })

  test("the registry-publish path stays canary-gated: dispatch-only, never a push", () => {
    assert.match(
      text,
      /^    if: always\(\) && github\.event_name == 'workflow_dispatch' && vars\.REGISTRY_READY == 'true'$/m,
      "the publish gate is dispatch-only behind REGISTRY_READY (the flat-release need green-skips on dispatch, hence always())",
    )
    assert.ok(!/publish:[\s\S]*?if: github\.event_name == 'push'/.test(text), "the publish job must never ride the push trigger")
  })
})

describe("the flat-tag distribution contract (tags point at the orphan dist commit, never at main)", () => {
  test("a release-plan gate parses the release commit with the kit's own parser at the pinned sha", () => {
    assert.match(text, /^  release-plan:$/m, "the release-plan gate job is the release-commit decision")
    assert.match(text, /^          repository: matthew-dresden\/opencode-release-kit$/m)
    assert.match(text, /node scripts\/release\/release-commit\.mjs --title "\$COMMIT_TITLE" --tag-prefix "\$TAG_PREFIX" --output "\$\{GITHUB_OUTPUT\}"/, "the gate must use the kit's release-commit parser, not a local regex")
  })

  test("the release-pr arm green-skips on release commits and dispatch (the kit's own tag arm would tag github.sha, and main commits never carry flat tags)", () => {
    const releasePrJob = text.slice(text.indexOf("  release-pr:"), text.indexOf("  flat-release:"))
    assert.match(releasePrJob, /^    if: github\.event_name == 'push' && needs\.release-plan\.outputs\.is-release != 'true'$/m)
  })

  test("the release-pr arm is the committed range-bounded caller over the pinned kit modules", () => {
    const releasePrJob = text.slice(text.indexOf("  release-pr:"), text.indexOf("  flat-release:"))
    assert.match(releasePrJob, /node packages\/anthropic-multi-account\/scripts\/open-release-pr\.mjs \\/, "the release PR is opened by the committed bounded caller")
    assert.match(releasePrJob, /^            --kit-dir release-kit\/scripts\/release$/m, "the caller imports the kit modules from the pinned checkout, never a registry")
    assert.match(releasePrJob, /^          RELEASE_KIT_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}$/m, "the kit modules ride the minted App token, never a bare PAT")
  })

  test("the flat-release arm runs only on release commits and tags the ORPHAN sha through the kit's executor", () => {
    const flatJob = text.slice(text.indexOf("  flat-release:"), text.indexOf("  publish:"))
    assert.match(flatJob, /^    if: needs\.release-plan\.outputs\.is-release == 'true'$/m)
    assert.match(flatJob, /node packages\/anthropic-multi-account\/scripts\/cut-flat-dist\.mjs \\/, "the orphan dist commit is cut by the committed cutter")
    assert.match(flatJob, /node release-kit\/scripts\/release\/tag-release\.mjs \\/, "the tag is created by the kit's immutable-tag executor")
    assert.match(flatJob, /--sha "\$ORPHAN_SHA" \\/, "the executor must be handed the resolved orphan sha")
    // The executor's sha input is wired from the cutter's output - pinned
    // positively INSIDE the tag step's own slice (env + run block), so
    // silently re-pointing that env line at the pushed commit fails here
    // instead of pointing the flat tag at a main commit.
    const tagStep = flatJob.slice(flatJob.indexOf("- name: Tag the orphan dist commit"))
    assert.match(tagStep, /^          ORPHAN_SHA: \$\{\{ steps\.cut\.outputs\.orphan-sha \}\}$/m)
    assert.match(tagStep, /^          RELEASE_TAG: \$\{\{ needs\.release-plan\.outputs\.tag \}\}$/m)
    // The pushed commit's sha and every alias must never feed the tag
    // executor, in any spelling - the flat tag lands at the orphan dist
    // commit, never at main. Matching lazily across the whole job keeps the
    // ban additive-call-proof: a second executor call with a main sha fails.
    assert.ok(!/tag-release[\s\S]*?--sha "\$\{\{ github\.sha \}\}"/.test(flatJob), "github.sha must never feed the tag executor")
    assert.ok(!/tag-release[\s\S]*?--sha "\$GITHUB_SHA"/.test(flatJob), "the GITHUB_SHA alias must never feed the tag executor")
    assert.ok(!flatJob.includes("--sha \"$RELEASE_SHA\""), "the release commit's sha must never feed the tag executor")
    assert.match(flatJob, /node release-kit\/scripts\/release\/github-release\.mjs/, "the GitHub release publishes at the orphan commit")
  })

  test("the orphan cutter refuses main-anchored tags by construction (parentless commit, released through the staging ref)", () => {
    const cutter = readFileSync(join(repoRoot, "packages", "anthropic-multi-account", "scripts", "cut-flat-dist.mjs"), "utf8")
    assert.match(cutter, /commit-tree/, "the orphan commit is cut with git commit-tree")
    assert.match(cutter, /the cut commit is not an orphan \(it carries parents\)/, "the cutter fails loud if the commit carries parents")
    // The parentless guarantee is enforced by the cutter's own vitest suite
    // (a throwaway repo + git rev-list --parents), not asserted here - this
    // shape test reads that suite and pins its presence, so removing the
    // rev-list guard fails here too.
    const cutterSuite = readFileSync(join(repoRoot, "packages", "anthropic-multi-account", "tests", "scripts", "cut-flat-dist.test.ts"), "utf8")
    assert.ok(cutterSuite.includes("rev-list"), "the cutter's vitest suite must verify the orphan is parentless (git rev-list --parents in a throwaway repo)")
  })
})

describe("the superseded changesets machinery is gone", () => {
  test("no .changeset/ directory", () => {
    assert.equal(existsSync(join(repoRoot, ".changeset")), false, ".changeset/ is replaced by the kit's release flow")
  })

  test("no changesets action or changeset reference in any workflow", () => {
    const workflowsDir = join(repoRoot, ".github", "workflows")
    for (const name of readdirSync(workflowsDir)) {
      const workflow = readFileSync(join(workflowsDir, name), "utf8")
      assert.equal(workflow.includes("changesets/action"), false, `${name} must not carry the changesets action`)
      assert.equal(/\.changeset\//.test(workflow), false, `${name} must not reference .changeset/ paths`)
      assert.equal(/changeset-release\/main/.test(workflow), false, `${name} must not reference the changeset-release branch`)
    }
  })

  test("no @changesets dependencies anywhere and no changeset scripts in the root package.json", () => {
    const root = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
    const manifests = [join(repoRoot, "package.json")]
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(dir, entry.name))
        else if (entry.name === "package.json") manifests.push(join(dir, entry.name))
      }
    }
    walk(join(repoRoot, "packages"))
    assert.ok(manifests.length > 1, "the workspace manifests exist to scan")
    for (const manifestPath of manifests) {
      const pkg = JSON.parse(readFileSync(manifestPath, "utf8"))
      for (const depGroup of ["dependencies", "devDependencies", "peerDependencies"]) {
        for (const name of Object.keys(pkg[depGroup] ?? {})) {
          assert.ok(!name.startsWith("@changesets/"), `${manifestPath} ${depGroup} must not carry ${name}`)
        }
      }
    }
    for (const script of Object.keys(root.scripts ?? {})) {
      assert.ok(!script.startsWith("changeset"), `the changeset* scripts must stay retired (found ${script})`)
    }
    assert.ok(!/changeset (version|publish|status)/.test(JSON.stringify(root.scripts)), "no script may invoke the changesets CLI")
  })

  test("the changesets release-PR classifier is fully retired (script and test)", () => {
    assert.equal(existsSync(join(repoRoot, "packages", "anthropic-multi-account", "scripts", "classify-claude-code-release-pr.mjs")), false, "the changesets release-PR classifier is superseded")
    assert.equal(existsSync(join(repoRoot, "packages", "anthropic-multi-account", "tests", "scripts", "classify-claude-code-release-pr.test.ts")), false, "the classifier's test is superseded with it")
  })

  test("the claude-code automation no longer produces or defers on changesets", () => {
    const watch = readFileSync(join(repoRoot, ".github", "workflows", "claude-code-live-template-watch.yml"), "utf8")
    assert.equal(watch.includes(".changeset"), false, "the live-template watch must not reference .changeset")
    assert.equal(watch.includes("claude-code-auto-release"), false, "the changesets isolation label is retired with the machinery")
    const prepare = readFileSync(join(repoRoot, "packages", "anthropic-multi-account", "scripts", "prepare-live-fingerprint-pr.mjs"), "utf8")
    assert.equal(prepare.includes(".changeset"), false, "the update-PR preparer must not write changesets")
  })

  test("CODEOWNERS no longer guards the retired .changeset/ path", () => {
    const codeowners = readFileSync(join(repoRoot, ".github", "CODEOWNERS"), "utf8")
    assert.equal(codeowners.includes("/.changeset/"), false, "CODEOWNERS must not name the retired path (repo-controls fails a rule whose path is gone)")
  })
})
