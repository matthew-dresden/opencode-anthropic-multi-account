---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the scheduled usage refresh observes its result and emits failures loud (B-W7-33/B-W7-34 closed)

A scheduled refresh cycle discarded its outcome: a crash escaped as an unhandled rejection and the cycle died with nothing emitted anywhere. The cycle now observes its result - failures surface on the error channel naming the failed and checked counts and the stale-snapshot consequence, a crash surfaces with its cause, and the schedule re-arms either way. The refresh error handler was optional and the default configuration wired nothing, so a failed refresh emitted nothing while the account's usage data silently aged; the default handler now emits the account, provider, status, and cause on the error channel, and callers wiring their own handler are unchanged.
