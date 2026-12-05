---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: a usage-API outage degrades loudly, its reason never discarded (B-W7-32 closed)

When the usage API was unreachable or returned an error, the rate-limit plane silently fell into its degraded routing posture (continuing on cached usage) and discarded the failure reason, so the outage was invisible and could persist with no indication. The outage now always lands on the error channel naming the account, the consequence (routing falls back to cached usage, which may be stale), and the cause, for both a thrown fetch error and a non-ok usage result.
