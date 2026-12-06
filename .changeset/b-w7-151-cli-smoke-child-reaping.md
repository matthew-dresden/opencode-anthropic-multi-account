---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
"@kyoli-gam/cli": patch
"@kyoli-gam/provider-claude-code": patch
---

Fix: the opencode and codex smoke children started by the `kyoli` CLI are always reaped with their whole process group (B-W7-151 follow-up).

`kyoli doctor opencode --run` and `kyoli doctor codex --e2e` (`--opencode`, `--codex-cli`, `--codex-cli-tools`) each had a private copy of an `execFileWithTimeout` that, on a timeout, sent SIGTERM (then SIGKILL after one second) to the direct child only and rejected without waiting for it to exit. A descendant the child left behind, or one that ignored SIGTERM, survived forever, and after a clean or non-zero exit any descendant survived as well. The two copies are replaced by one shared `execFileWithTimeout` (`packages/cli/src/exec-file.ts`) built on the claude capture engine from the earlier B-W7-151 fix: the child runs in its own process group (POSIX), the call settles only after the child has exited, and the group is ended on every path (timeout: SIGTERM then SIGKILL after the bounded grace, with stragglers SIGKILLed as soon as the child exits; clean or non-zero exit: leftovers SIGKILLed immediately; parent exit or SIGINT, SIGTERM or SIGHUP: every live group SIGKILLed immediately). `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (default 2000) now also bounds the SIGTERM-to-SIGKILL grace for these smoke children; before, the grace was a fixed one second. The messages and output handling callers rely on are unchanged for the paths that existed before: `Command timed out after <N>ms: ...`, `Command failed with code N|signal X: ...`, the spawn-error message, the complete untruncated stdout and stderr on timeout and non-zero-exit rejections, and the `Database migration complete` retry.

One new failure mode: a set-but-malformed `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (anything other than a non-negative integer of at most 2147483647 milliseconds, including an empty string) now makes the smoke checks fail before any child is spawned, with an `ExecFileError` whose message names the variable and whose `cause` is the engine's typed error (empty stdout and stderr). Any other engine failure (a spawn failure, a failed termination) is surfaced the same way, and a failed termination can settle before the child has exited.

To serve both callers the engine gained an opt-in `output: "full"` mode (stdout piped, both streams returned complete); the default stays stdout ignored with a 4000-character stderr tail, so the claude capture sites behave as before. The engine is exported as the new `@kyoli-gam/provider-claude-code/capture-child` subpath. Captured output is now decoded by the stream, so a multi-byte character split across two chunks is no longer corrupted.

Not covered: a parent killed with SIGKILL cannot run any cleanup, so its smoke child is not reaped in that case; the Windows path (`taskkill /T /F`) is not exercised by the automated tests; the `execFileSync` probes in `oauth-browser.ts` and the CLI entry point are separate and unchanged.
