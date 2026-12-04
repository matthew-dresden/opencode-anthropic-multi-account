---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the plugin load and the fingerprint capture fail typed, never silently degrade (B-W7-07/B-W7-08 closed)

The Anthropic plugin swallowed its lifecycle initialization failure (`lifecycle.load({type:"api"}).catch(() => {})`), so a corrupt or unreadable accounts store left the chat hooks running over an uninitialized lifecycle; the failure now propagates out of the plugin function and OpenCode surfaces the plugin load failure loudly. The fingerprint capture never read the spawned `claude --print` exit code or stderr, so a failing capture resolved like a success and the stale bundled fingerprint silently stayed in force; the spawn now pipes stderr and rejects with the exit code/signal plus a bounded excerpt, a claude that exits cleanly without reaching the capture server fails typed, and capture process failures propagate through `captureLiveTemplateAsync`/`refreshLiveFingerprintAsync` - null is reserved for the two legitimate forms (no claude binary; the bundled-mismatch guard).
