# @kyoli-gam/provider-claude-code

Claude Code OAuth provider adapter for kyoli Server Mode.

The adapter builds Claude Code-compatible upstream requests from stored OAuth accounts.
Live `/v1/messages` generation is disabled by default; safer count-tokens smoke checks
remain available.

## OAuth

Claude Code OAuth settings resolve in this order:

1. `KYOLI_CLAUDE_OAUTH_*` environment overrides
2. locally installed `claude` binary scan, cached by binary hash
3. bundled fallback values

Useful overrides:

```bash
KYOLI_CLAUDE_CODE_PATH=/path/to/claude
KYOLI_CLAUDE_OAUTH_CLIENT_ID=...
KYOLI_CLAUDE_OAUTH_AUTHORIZE_URL=...
KYOLI_CLAUDE_OAUTH_TOKEN_URL=...
KYOLI_CLAUDE_OAUTH_SCOPES=...
KYOLI_CLAUDE_API_BASE_URL=...
```

Account setup:

```bash
kyoli login claude
kyoli accounts status claude-code
```

## Request fidelity

The provider reconstructs the Claude Code request shape:

- Claude Code-style headers and OAuth beta flags;
- stable session IDs;
- `metadata.user_id` with account/device/session identity;
- Claude Code system/template fields;
- bundled Claude Code tool template when the caller sends no tools;
- tool-name masking and reverse mapping for custom tool names;
- beta rejection retry and long-context fallback retry.

Run the Claude doctor commands below to verify the local Claude Code binary, bundled
template, and outbound wire shape.

## Live controls

```bash
KYOLI_CLAUDE_ALLOW_LIVE_MESSAGES=1
KYOLI_CLAUDE_PACE_MIN_MS=500
KYOLI_CLAUDE_PACE_JITTER_MS=250
KYOLI_CLAUDE_SESSION_IDLE_MS=900000
KYOLI_CLAUDE_SESSION_JITTER_MS=30000
KYOLI_CLAUDE_SESSION_MAX_AGE_MS=3600000
KYOLI_CLAUDE_DRAIN_ON_CANCEL=1
KYOLI_CLAUDE_DRAIN_TIMEOUT_MS=300000
KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS=2000
```

`KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` bounds the grace a spawned child gets between SIGTERM
and SIGKILL when it times out. It applies to the throwaway `claude --print -p hi`
fingerprint-capture child (started by the live fingerprint refresh and the template-drift
doctor check) and, because they run through the same engine, to the `kyoli` CLI's opencode and
codex smoke children (`doctor opencode --run`, `doctor codex --e2e` with `--opencode`,
`--codex-cli` or `--codex-cli-tools`). On POSIX the child runs in its own process group, and
the call only settles after the child has exited.
What happens to the group depends on the path:

- **Timeout:** the group gets SIGTERM, then SIGKILL once the grace elapses. If the child exits
  before then, anything it left in the group is SIGKILLed at that moment.
- **Clean or non-zero exit:** once the child has exited, any descendants it left in the group
  are SIGKILLed immediately (no grace).
- **Spawn error after the child started:** the group is SIGKILLed immediately (no grace).
- **This process exits, or receives SIGINT, SIGTERM or SIGHUP mid-run:** every live child
  group is SIGKILLed immediately (no grace). For the three signals the signal is then
  re-raised unless another listener handles it, so the process still ends as it would have.

The value is a non-negative integer number of milliseconds, at most `2147483647` (the largest
delay a Node timer accepts); the default is `2000` when unset. Anything else, including an
empty string, fails the call with a typed error before any child is spawned, instead of being
ignored. The same value
also bounds how long the cleanup retries a signal the OS transiently refuses (macOS answers
EPERM for a group that is mid fork or exit).

On Windows the child's process tree is force-killed with `taskkill /T /F` (there is no
graceful stage, so the grace does not apply). A parent killed with SIGKILL cannot run any
cleanup, so its child is not reaped.

A call settles when the child's stdout/stderr pipes close, so a descendant that leaves the
process group (for example with `setsid`) and keeps those pipes open is outside the group kill
and can delay settlement until it closes them.

### Shared child engine (`@kyoli-gam/provider-claude-code/capture-child`)

The spawn and teardown engine is exported as the `capture-child` subpath
(`runCaptureChild`, `CaptureChildError`, `readCaptureKillGraceMs`). By default it keeps only
the last 4000 characters of stderr and ignores stdout, which is what the claude capture sites
use. Pass `output: "full"` to pipe stdout as well and get both streams back complete and
untruncated (`CaptureChildResult.stdout` is empty otherwise). The CLI's
`execFileWithTimeout` is built on this option, so the opencode and codex smoke checks keep
the same buffered output while their children are reaped like the capture child.

Full `/v1/messages` generation is gated by `KYOLI_CLAUDE_ALLOW_LIVE_MESSAGES=1`.
The default smoke check uses `/v1/messages/count_tokens`:

```bash
kyoli doctor claude --smoke
```

## Checks

```bash
kyoli doctor claude --binary
kyoli doctor claude
kyoli doctor claude --template
kyoli doctor claude --wire
kyoli doctor claude --obedience
kyoli doctor claude --smoke
```

## Related

- [Root README](../../../README.md)
- [`@kyoli-gam/gateway`](../../gateway)
- [`opencode-anthropic-multi-account`](../../anthropic-multi-account)
