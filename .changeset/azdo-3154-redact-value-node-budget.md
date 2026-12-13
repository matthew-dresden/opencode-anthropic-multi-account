---
"opencode-multi-account-core": patch
---

`redactValue` is work-bounded on shared-reference structures (Azure DevOps #3154).

`redactValue` capped depth and cut cycles but re-walked a shared sub-structure once per reference path - a fan-out DAG grew roughly 7.5x per level (about 700 ms at fan-out 8, depth 7), so a hostile structure reaching a log call could stall it. The walk is now memoizing: every node contributes ONE redacted copy per `redactValue` call, so a shared reference is walked once no matter how many paths reach it. A node budget (`MAX_WALK_NODES`, 1,048,576 walk calls per call - about 64 ms per million short strings, so legitimate wide payloads stay inside it) caps the total; beyond the budget the remainder fails to the conservative redaction (`[REDACTED]`), never unbounded work. Cycle markers and depth markers are unchanged, and the walk state is fresh per call.
