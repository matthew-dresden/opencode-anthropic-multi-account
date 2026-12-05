---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: corrupt account rows and failed schema migrations fail typed and loud, never silent (B-W7-35/B-W7-36 closed)

A SQLite account row whose credentials_json or metadata_json column did not hold a JSON object was silently coerced to an empty record: the account loaded with garbage-or-empty credentials and only failed much later as an unexplained 401. Row parsing now throws a typed CorruptAccountRowError naming the account id, provider, kind, and the offending column, with a redacted parse-error summary (position only) as the cause - the raw parser message can embed payload fragments and is never surfaced; well-formed but non-object values (arrays, scalars, null) fail the same way instead of coercing. Separately, the schema migration wrapped every ALTER TABLE in a bare catch whose only justification was the duplicate-column steady state, so a locked database or an IO error was swallowed and the migration silently never happened; column absence is now detected by inspection (pragma table_info, the pattern request-logs.ts already uses) and ALTER TABLE failures propagate loud.
