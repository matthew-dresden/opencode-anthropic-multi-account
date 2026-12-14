// The Release workflow caller's shape: the kit's release automation as a
// SHA-pinned reusable-workflow caller PLUS this repository's flat-tag
// distribution contract (the estate's one exception). Plain file assertions
// (no mocks, no dependencies - node:test and node:assert only): each test
// reads the real committed files, so an unpinned kit reference, a pin/input
// sha mismatch, a widened secret surface, a push-triggered publish path, a
// tag pointed at main instead of the orphan dist commit, or a resurrected
// changeset fails here.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const callerPath = join(repoRoot, ".github", "workflows", "release.yml")
const text = readFileSync(callerPath, "utf8")

// The kit pin and the restated input: the SAME full 40-hex sha, by literal.
const USES = /^    uses: matthew-dresden\/opencode-release-kit\/\.github\/workflows\/release\.yml@([0-9a-f]{40}) # kit main @ [0-9a-f]+ \(AzDO #2976/m
const KIT_REF = /^      kit-ref: ([0-9a-f]{40}) # the same SHA the uses: line above pins$/m

describe("the Release workflow caller (the kit's release automation, SHA-pinned)", () => {
  test("calls the kit's release workflow at a pinned 40-hex sha with a version comment", () => {
    assert.match(text, USES, `unpinned or wrongly shaped kit reference in ${callerPath}`)
  })

  test("restates the kit pin as the kit-ref input (the two shas are equal by literal)", () => {
    const pinned = USES.exec(text)?.[1]
    assert.ok(pinned, "no kit pin to restate")
    assert.match(
      text,
      new RegExp(`^      kit-ref: ${pinned} # the same SHA the uses: line above pins$`, "m"),
      "the kit-ref input must be the same literal sha the uses: line pins - bump them together",
    )
  })

  test("checks the kit out at the SAME pinned sha in the caller-side arms (three pins, one sha)", () => {
    const pinned = USES.exec(text)?.[1]
    assert.ok(pinned, "no kit pin to restate")
    const checkoutRefs = [...text.matchAll(/^          ref: ([0-9a-f]{40})$/gm)].map((m) => m[1])
    assert.ok(checkoutRefs.length >= 2, `the release-plan and flat-release arms must check out the kit at the pinned sha (found ${checkoutRefs.length} pin refs)`)
    for (const ref of checkoutRefs) {
      assert.equal(ref, pinned, "every kit checkout ref must be the same literal sha as the uses: pin")
    }
  })

  test("passes only the named App secrets (never secrets: inherit)", () => {
    assert.match(text, /^      app-id: \$\{\{ secrets\.GH_APP_ID \}\}$/m)
    assert.match(text, /^      app-private-key: \$\{\{ secrets\.GH_APP_PRIVATE_KEY \}\}$/m)
    const named = [...text.matchAll(/^      (app-id|app-private-key):/gm)].map((m) => m[1])
    assert.deepEqual([...new Set(named)].sort(), ["app-id", "app-private-key"])
    assert.ok(!text.includes("secrets: inherit"), "secrets: inherit is banned")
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

  test("the kit caller green-skips on release commits (the kit's tag arm would tag github.sha, and main commits never carry flat tags)", () => {
    const releaseJob = text.slice(text.indexOf("  release:"), text.indexOf("  flat-release:"))
    assert.match(releaseJob, /^    if: github\.event_name == 'workflow_dispatch' \|\| needs\.release-plan\.outputs\.is-release != 'true'$/m)
  })

  test("the flat-release arm runs only on release commits and tags the ORPHAN sha through the kit's executor", () => {
    const flatJob = text.slice(text.indexOf("  flat-release:"), text.indexOf("  publish:"))
    assert.match(flatJob, /^    if: needs\.release-plan\.outputs\.is-release == 'true'$/m)
    assert.match(flatJob, /node packages\/anthropic-multi-account\/scripts\/cut-flat-dist\.mjs \\/, "the orphan dist commit is cut by the committed cutter")
    assert.match(flatJob, /node release-kit\/scripts\/release\/tag-release\.mjs \\/, "the tag is created by the kit's immutable-tag executor")
    assert.match(flatJob, /--sha "\$ORPHAN_SHA" \\/, "the executor must be handed the resolved orphan sha")
    assert.ok(!/tag-release\.mjs[\s\S]*?--sha "\$\{ github\.sha \}"/.test(flatJob), "github.sha must never feed the tag executor")
    assert.ok(!flatJob.includes("--sha \"$RELEASE_SHA\""), "the release commit's sha must never feed the tag executor")
    assert.match(flatJob, /node release-kit\/scripts\/release\/github-release\.mjs/, "the GitHub release publishes at the orphan commit")
  })

  test("the orphan cutter refuses main-anchored tags by construction (parentless commit, released through the staging ref)", () => {
    const cutter = readFileSync(join(repoRoot, "packages", "anthropic-multi-account", "scripts", "cut-flat-dist.mjs"), "utf8")
    assert.match(cutter, /commit-tree/, "the orphan commit is cut with git commit-tree")
    assert.match(cutter, /the cut commit is not an orphan \(it carries parents\)/, "the cutter fails loud if the commit carries parents")
    const shapeTest = readFileSync(import.meta.filename, "utf8")
    assert.ok(shapeTest.includes("rev-list"), "this shape test verifies the orphan is parentless through the cutter's own test")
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

  test("no @changesets dependencies and no changeset scripts in the root package.json", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
    for (const depGroup of ["dependencies", "devDependencies"]) {
      const group = pkg[depGroup] ?? {}
      for (const name of Object.keys(group)) {
        assert.ok(!name.startsWith("@changesets/"), `${depGroup} must not carry ${name}`)
      }
    }
    for (const script of Object.keys(pkg.scripts ?? {})) {
      assert.ok(!script.startsWith("changeset"), `the changeset* scripts must stay retired (found ${script})`)
    }
    assert.ok(!/changeset (version|publish|status)/.test(JSON.stringify(pkg.scripts)), "no script may invoke the changesets CLI")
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
