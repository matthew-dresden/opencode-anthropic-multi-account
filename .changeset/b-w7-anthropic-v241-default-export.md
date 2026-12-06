---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the anthropic plugin loads again under opencode 2.4.x and offers its OAuth login method.

opencode 2.4.5 validates a plugin module's `default` export (an `id` plus a `setup` or `effect` function) and ignores hooks returned from `setup`. The anthropic plugin's bundle exported only the named `ClaudeMultiAuthPlugin`, so the loader rejected it with `Plugin must export a default definition ... Missing key at ["default"]` and the Anthropic login picker fell back to API-key only. This restores the 2.4.x registration plane (`src/v241/`: the integration OAuth method, the `model.request` / `http.response` request seam, the auth.json pool seed, and the API-key coexistence warning) over the current runtime modules, exports its definition as the module default, and pins the loader contract with permanent tests against the source module and the built bundle. The named export is unchanged.

The restored plane fails typed instead of failing soft: a token exchange without a `refresh_token`, a pasted code that is not `code#state` with the expected state, and a refresh for a credential the account pool does not hold all throw typed errors with a remediation; every non-added `addAccount` outcome (duplicate refresh token, credentials replaced, store duplicate) is logged; host-shape drift in the integration listing fails typed and is logged at error level; and its log lines reach the host client sink (stderr when the host exposes none, or when the sink rejects). The request seam only injects the pool's Bearer token for the anthropic provider on the https Anthropic API origin (scheme, host and port).
