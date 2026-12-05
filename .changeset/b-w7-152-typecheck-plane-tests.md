---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"@kyoli-gam/provider-claude-code": patch
"@kyoli-gam/provider-codex-chatgpt": patch
---

The typecheck plane now covers tests repo-wide (B-W7-152): every package's tsconfig include covers `tests/**/*` alongside `src/**/*`, so a type-invalid test file fails `turbo run typecheck` the same way src does — the B-W7-114 bug class (type-broken tests passing CI) is structurally closed.

The gate surfaced 166 pre-existing test type errors; all fixed with minimal behavior-preserving type fixes. The recurring classes: optional-but-always-implemented manager interface methods (`markSuccessAtRevision?` et al.) called directly in tests now carry honest non-null assertions; stale `ReturnType<typeof vi.spyOn<console, "log">>` annotations became `MockInstance<typeof console.log>`; mock objects missing interface members (e.g. `markSuccess` on the codex executor mock) gained the missing `vi.fn()` members; StoredAccount/ManagedAccount fixtures gained their now-required fields; implicit-any callback params got real annotations; the anthropic package's tsconfig adds `allowJs` so tests importing `scripts/*.mjs` helpers typecheck against the implementations' inferred exports; the gateway tsconfig gains the `@kyoli-gam/provider-codex-chatgpt` source path mapping its tests already import through; two src type declarations were corrected without behavior change — the claude-code `CliVersionProbe` test-hook type narrowed to the single call shape the implementation actually invokes (`packages/providers/claude-code/src/cli-version.ts`, type alias only, runtime unchanged), and the cli usage-refresh error logger's provider param widened to the honest `provider: string` label the formatter actually prints (`packages/cli/src/usage-refresh-logging.ts`, declaration only — core's `ProviderId` events remain assignable; nothing changes at runtime).
