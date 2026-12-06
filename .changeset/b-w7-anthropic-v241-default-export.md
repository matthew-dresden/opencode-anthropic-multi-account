---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the anthropic plugin loads again under opencode 2.4.x and offers its OAuth login method.

opencode 2.4.5 validates a plugin module's `default` export (an `id` plus a `setup` or `effect` function) and ignores hooks returned from `setup`. The anthropic plugin's bundle exported only the named `ClaudeMultiAuthPlugin`, so the loader rejected it with `Plugin must export a default definition ... Missing key at ["default"]` and the Anthropic login picker fell back to API-key only. This restores the v2.4.x registration plane (`src/v241/`: the integration OAuth method, the `model.request` / `http.response` request seam, the auth.json pool seed, and the API-key coexistence warning) over the current runtime modules, exports its definition as the module default, and pins the loader contract with a permanent test against the built bundle. The named export is unchanged.
