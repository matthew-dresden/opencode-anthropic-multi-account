---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the OAuth config detection fails typed on misconfiguration and failure, never silently runs the prod fallback (B-W7-14/B-W7-15/B-W7-16 closed)

A set-but-missing ANTHROPIC_CC_PATH silently fell through to candidate auto-detection; it now fails typed naming the variable, the path, and the remediation. An unreadable or malformed OAuth override file was conflated with an absent override and silently ignored; it now fails typed naming the path (ENOENT stays a legitimate absent). A detection failure (unreadable binary, cache error) silently swapped in the hardcoded prod OAuth endpoints and memoized them with a source:"fallback" marker nothing ever read; the failure now propagates typed, memoization stays unset so a retry re-runs the detection, and only the no-binary-found path resolves the fallback.
