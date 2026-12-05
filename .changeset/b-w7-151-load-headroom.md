---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
"@kyoli-gam/provider-codex-chatgpt": patch
---

the documented load-fragile tests get per-test time headroom, assertions unchanged (B-W7-151).

These tests fail on pristine main under parallel/CI load (victims rotate run to run; the ledger row B-W7-151 carries the accumulated evidence): the bootstrap-heavy auth-loader tests and the B-W7-49 bootstrap-sync test in anthropic-multi-account, the B-W7-52 intermittent-failures heartbeat test (5s waitFor budget vs a real-timer loop), and the codex-chatgpt file-finalize poll test (injected 25ms wall-clock poll budget lapses under CPU contention). Each now carries an explicit per-test timeout option (and, where the starvation source was in-test, a raised wait/poll budget); no assertion was weakened or changed.
