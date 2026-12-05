---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

the oauth-config cache, the bundled||shared||defaults source chains, and the claude version probes fail loud: a corrupt cache read warns naming the path and cause, a failed preserved-entries read skips the save instead of clobbering the cache down to a single entry, write failures warn while staying best-effort (B-W7-118); a fallback chain that lands on its hardcoded last resort names the field and the configured sources that did not supply it (B-W7-119); probe failures name the candidate and cause, and the all-probes-failed demotion to candidates[0] announces itself while keeping the pick (B-W7-126).
