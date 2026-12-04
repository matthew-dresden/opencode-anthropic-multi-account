---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the OAuth-drift CI gate is never green on inconclusive or broken probe infrastructure (B-W7-17 closed)

The headless authorize probe repackaged Chromium-launch and navigation failures into an inconclusive verdict, and the contract summarized any inconclusive mix as drifted:false - so the CI gate exited 0 (green) precisely when the probe infrastructure was broken. Inconclusive verdicts now fail the gate (drifted true, naming the investigation), probe failures propagate as infrastructure failures with no report at all and a distinct exit 3, and only real classified verdicts drive the exit code through the report.
