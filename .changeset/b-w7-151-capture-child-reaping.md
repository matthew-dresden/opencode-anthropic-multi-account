---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the claude fingerprint-capture child is always terminated (B-W7-151).

The throwaway `claude --print -p hi` child spawned by the live fingerprint refresh and the template-drift check used to be killed only on timeout, and only the direct child: a descendant it left behind survived every outcome, and a capture still in flight when the host process exited (or was interrupted) left the `claude` running forever, starving later work on a busy machine. The two capture sites now share one helper that runs the child in its own process group (POSIX), and the capture call settles only after the child has exited. How the group is ended depends on the path: on a timeout it gets SIGTERM, then SIGKILL after a bounded grace (stragglers are SIGKILLed as soon as the child itself exits); after a clean or non-zero exit any descendants left in the group are SIGKILLed immediately; after a spawn error the group is SIGKILLed immediately; and when the host process exits or receives SIGINT, SIGTERM or SIGHUP mid-capture, every live capture group is SIGKILLed immediately with no grace (the signal is then re-raised unless another listener handles it). The grace is configurable with `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` (non-negative integer milliseconds, at most 2147483647, default 2000); a malformed value fails the capture typed. Windows force-kills the process tree with `taskkill /T /F` (not exercised by the automated tests). A parent killed with SIGKILL cannot be intercepted, so its capture child is not reaped in that case.

The anthropic package's unit tests no longer spawn a real `claude`: plugin initialisation fires a fire-and-forget live fingerprint refresh, which on a machine with `claude` installed started (and abandoned) a real capture in every plugin-loading test. A package-wide vitest setup file now makes that refresh a no-op, and a guard test fails if the wiring is lost.
