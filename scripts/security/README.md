# Security kit

Enforces the house rule: no secret-shaped material (real, test, or synthetic) in code or git history, ever. Real credentials are fetched from AWS SSM at runtime; test crypto material is generated at runtime.

## Layers

1. **Local hooks** (`githooks/`)
   - `pre-commit` scans staged changes.
   - `pre-push` runs `scripts/security/scan-push-range.sh`: the commits the push transfers, against the reviewed baseline (AzDO 2982, owner approved 2026-12-08: the hook scan is scoped to the pushed range so unrelated tags and branches that are not ancestors of a pushed tip no longer block a push in a shared clone; no baseline loosening).
2. **CI** (`.github/workflows/security.yml`, job `gitleaks secret scan (new findings)`; gitleaks pinned to v8.30.1). The job runs on every push and pull request. Marking it a required status check in branch protection is an owner setting that is not configured yet, so a red result on it does not by itself block a merge.
   - the range scan (new findings only, unbaselined), and
   - the same `scripts/security/scan-history.sh` as before (full history of every ref, baseline), so a missing local hook cannot skip the gate, and
   - these hook tests.
3. **GitHub side**: secret scanning and push protection are enabled on the repository.

`scan-history.sh` is the single shared full-history command (CI only since the AzDO 2982 scoping; the pre-push hook runs `scan-push-range.sh` instead). Both need gitleaks on PATH and `.gitleaks-baseline.json` at the repo root; both fail fast (no scan) if either is missing. `scan-history.sh` runs `gitleaks detect --redact --verbose --baseline-path .gitleaks-baseline.json` over the whole history.

`scan-push-range.sh` (the pre-push hook's scan) reads git's pre-push stdin, skips deletions, and scans what the push transfers: per pushed ref, `--no-merges <pushed tip> --not <remote sha>` for an update, and `--no-merges <pushed tip> --not <remote-tracking refs>` for a creation - one `--not` for the whole exclusion list, since git's `--not` is a toggle; exclusions are normalized to resolved commit shas. Unrelated tags and branches that are not ancestors of a pushed tip are out of range anyway, so they do not re-block a push; a commit in the pushed ancestry is scanned even if a local tag or branch carries it (pinned by a test), and anything outside the pushed ranges is CI's full-history territory.

## Install the hooks

From a clone or from a git worktree, run from the checkout root:

```sh
scripts/security/install-hooks.sh
```

It sets `core.hooksPath=githooks` in the repository's shared git config (`<git-common-dir>/config`). That config is **shared by every worktree** of the repository, so installing once covers them all. Outside a git checkout (a packed or installed copy without `.git`) the script skips and exits 0.

## The baseline policy

`.gitleaks-baseline.json` holds the reviewed findings that the scan tolerates. It exists only because history and release tags are immutable and consumed by pinned provenance, and they contain two owner-approved false-positive classes (approval recorded 2026-12-03, Azure DevOps #2930):

- the public Claude Code OAuth client ID constant, and
- the Anthropic beta feature-flag header strings (for example the `oauth-...,interleaved-thinking-...` lists).

Rules:

- A new finding anywhere in history, including a changed or re-added line of a baselined string, blocks. Remove it from the change.
- Extend the baseline **only** with an owner-approved finding class, in a reviewed baseline commit. Never to silence a new finding.
- Purging history (`git filter-repo`) is only for real secrets and only as an owner decision.
- A failing scan is never bypassed: no `--no-verify`, no config weakening, no allowlist or ignore additions to make it pass.

Baseline matching compares the rule, file, commit, author, dates, message, entropy, and line/column ranges (and the match and secret only without `--redact`). The baseline must therefore be generated with `--redact`, and the scan runs with `--redact`.

### Regenerate and review

From the repo root, with the pinned gitleaks (v8.30.1) on PATH and without passing a baseline:

```sh
gitleaks detect --source . --redact --no-banner --report-format json --report-path .gitleaks-baseline.json
```

The command exits 1 when findings exist; that is expected, since the findings are what the file records. Then review `git diff .gitleaks-baseline.json`: compare entries, not raw JSON order (the order can differ between runs), and every added entry must belong to an owner-approved class. Commit the baseline change on its own for review.

Every scan (the baselined scan, the CI range scan, and the regenerate command) also reads the pre-existing, owner-ruled exemptions in `.gitleaks.toml` (the path-scoped allowlist for the synthetic auth-test canaries) and `.gitleaksignore`. The baseline itself carries only git metadata that is already public in the immutable history (commit author names and emails, commit messages), with the matched values redacted.

### Flat release tags

The release flow cuts flat release commits (tags `v1.0.x`; `dist/index.js` in an orphan commit) - the flat-release arm of `.github/workflows/release.yml` builds the bundle, cuts the orphan distribution commit (`cut-flat-dist.mjs`) and tags the ORPHAN commit's sha through the release kit's immutable-tag executor; tags are never cut by hand anymore, and an existing tag is never moved. Those commits carry the two approved classes again, as findings in new commits, and baseline entries are pinned to the commit hash, author, and date. The owner's post-tag ritual, in order:

1. After the automated tag lands, regenerate the baseline per "Regenerate and review" (the new orphan commit's findings appear in the scan).
2. Review that every added entry belongs to an owner-approved class.
3. Land the baseline commit by PR.

The tag precedes the baseline because the automation tags immediately: `security.yml` triggers on branch pushes and pull requests, not tag pushes, so CI fails on the next branch or PR run after the orphan commit exists, until the baseline-extension commit has landed. The carried-forward approved classes ride inside each flat tree's own `.gitleaksignore` (verbatim from the source tree), the same lineage the driver's hand cuts carried across v1.0.1-v1.0.8.

## Tests

```sh
node --test "scripts/security/*.test.mjs"
```

Needs gitleaks and git on PATH; no other dependencies. (Node 22 takes globs, not a bare directory.) Each test builds a throwaway repo under the OS temp dir and generates all secret-shaped material at runtime; none is written in the source. They cover the shared full-history scan (baselined passes; new, changed, and re-added findings block; findings only on side branches or tag-only commits block; a missing baseline or missing gitleaks fails fast), the real `githooks/pre-push` (range-scoped per AzDO 2982: passes when nothing is pushed; passes a push of only deletions; blocks a finding in the pushed range; does not block a clean push when an unrelated tag carries a finding; passes a clean creation push among several unrelated finding-bearing refs; passes a creation push in a clone whose fetched remote-tracking refs carry findings; blocks a finding on a brand-new branch; blocks a finding-carrying creation push even when a local tag marks its tip; blocks a genuinely new finding beyond the fetched remote-tracking refs; scans a creation-style push whose remote sha is unknown to this clone; scans the creation half of a mixed update-plus-creation push; skips deletions while scanning the other refs; fails fast on a malformed local or remote sha, a missing baseline, and a missing gitleaks), and `install-hooks.sh` (from a clone, a worktree, and a directory without `.git`; fails without setting `core.hooksPath` when gitleaks is not on PATH).

Whether the committed baseline makes the real history scan clean is not a unit test: CI runs `scan-history.sh` on the real repository.
