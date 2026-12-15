# opencode-anthropic-multi-account

OpenCode plugin for multi-account Claude OAuth. It runs inside OpenCode and does not
launch `kyoli serve`.

Use this package for OpenCode Plugin Mode. Use Server Mode (`kyoli serve` +
`kyoli install opencode`) when the same account pool should also serve Codex CLI, SDK
clients, or a dashboard.

## Install

Add the plugin to `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugin": ["opencode-anthropic-multi-account@latest"]
}
```

If `plugin` already exists, append this package to the existing array.

Then log in with OpenCode's normal auth flow.

On opencode 2.4.x or later:

```bash
opencode auth login
```

Choose Anthropic, then the method labelled **Claude Multi-Auth**. It runs in code mode:
open the printed URL, approve access, and paste the displayed `code#state` value back
into the prompt (both parts are required; the state must match this login attempt).
Each run adds at most one account (re-authenticating an existing account replaces its stored credentials instead); run the same command again to add more. To skip the pickers:
`opencode auth login anthropic --method claude-multi-auth`.

The interactive account-management menu (add, check quotas, manage accounts, load
balancing, delete all) exists only on opencode before 2.4, where the method is labelled
**Claude Pro/Max (Multi-Auth)**; run `opencode auth login` there and choose that method
to open the menu or add accounts.

## Host compatibility

- **opencode 2.4.x and later** (verified against 2.4.5) requires the plugin module's
  default export to be `{ id: string, setup: fn }` or `{ id: string, effect: fn }`;
  a module without it fails to load with "Plugin must export a default definition with
  an id and an effect or setup function".
- `setup` must register through the context domains (`ctx.integration.transform` for the
  login method, `ctx.session.hook` for the request and rotation seams), because hooks
  objects returned from `setup` are ignored by the 2.4.x adapter.
- This package's default export is `v241Definition` (id `anthropic-multi-account`, defined
  in `src/v241/definition.ts`). The named `ClaudeMultiAuthPlugin` export remains the
  entry for hosts before 2.4.
- The loader contract is enforced by `tests/default-export-schema.test.ts`, against the
  source module and against the built `dist/index.js`.
- When the 2.4.x context exposes no host client (`ctx.client` omitted), log lines and
  notices from the 2.4.x plane go to the stderr-backed client; a log whose host sink
  rejects is re-emitted to stderr.
- A host `ctx.client` that is present but lacks `app.log`, `auth.set`, or
  `tui.showToast` fails typed at setup (a `HostContractError` naming the missing channel;
  see `resolveV241Client` in `src/v241/client.ts`) instead of degrading silently. Fix the
  host, or omit `ctx.client` to use the stderr-backed client.
- The pool's Bearer token is injected only for this plugin's served provider ids on
  the https Anthropic API origin (scheme, host and port of the detected OAuth config's
  `baseApiUrl`); any other base URL keeps its own headers. A `baseApiUrl` that is not
  an https URL fails typed instead of being trusted.
- Served provider ids (the anthropic pool mode): the `anthropic` base id exactly plus
  instance ids on the `anthropic-` dash prefix. A session hook registered with the
  host's exact-equality `providerID` filter would never see instance ids, so both
  session hooks register unfiltered and the handlers gate the served ids themselves.
  An instance id that names a pool in `multiauth-pools.json` (the estate's pool mode
  renders one pool per declaring instance, the pool name the instance's effective id)
  draws its Bearer from that pool's members - round-robin across sessions, sticky per
  session - and rotates inside that pool on 401/429. Rotation is in-pool on every
  path: the failover-plan probe for a bound request runs through the binding's own
  selection, so a declared chain cannot serve the instance from a foreign pool, and
  the store's global active account (the default pool's serving state) is never moved
  by instance traffic. In the pre-2.4 rotation-chain lane an exhausted bound pool
  fails with an error naming the pool; on the 2.4.x seam the fail-soft contract holds
  (headers untouched, a rotation warn names the pool). Every other served id (the
  base id, an instance with no pool block, a disabled pool) rides the default pool's
  active account. Pool-bound serving never moves the default pool's active account,
  and the default lane never selects through an instance's pool.

## Environment variables

| Variable | Purpose |
|---|---|
| `CLAUDE_MULTI_ACCOUNT_TRACE_PLUGIN` | Set to `1` to print load-time trace lines (`module loaded`, `plugin function called`) to stderr when diagnosing why the plugin does not load. Unset by default. |

The effort pin variables are described under "Claude Code effort".

## What it does

- Uses OpenCode's built-in `anthropic` provider.
- Stores accounts under OpenCode's config directory.
- Rotates accounts on auth/rate-limit failures.
- Refreshes tokens before expiry.
- Keeps routing sticky by default for prompt-cache-heavy sessions.

## Tool policy

Claude tool handling is OpenCode-first:

- preserve incoming OpenCode tools when present;
- use Claude Code template tools only when OpenCode sends no tools;
- fill missing `input_schema` from the template only when tool counts match;
- do not remap unknown OpenCode/custom tools onto Claude Code fallback tools.

This is an internal compatibility policy, not a third user-facing mode.

## Claude Code effort

For non-Haiku Claude Code requests, the plugin forwards a client-provided effort
from `output_config.effort`, `reasoning.effort`, `reasoning_effort`, or
`reasoningEffort`. It also maps OpenCode/Anthropic `thinking.budgetTokens`
or Anthropic wire `thinking.budget_tokens` into an output effort. If the client
does not provide one, it falls back to `high`.

Operators can pin the outbound effort with `CLAUDE_MULTI_ACCOUNT_EFFORT` or
`ANTHROPIC_MULTI_ACCOUNT_EFFORT`. Supported values are `low`, `medium`, `high`,
`xhigh`, `max`, `ultracode`, and `client`; `ultracode` is normalized to `xhigh`
on the wire.

## Server Mode migration

```bash
kyoli accounts import opencode --dry-run --provider claude-code
kyoli accounts import opencode --provider claude-code
kyoli install opencode
```

Do not keep this plugin enabled for Anthropic while also routing Anthropic through
`kyoli install opencode`, unless you are intentionally comparing both paths.

## Checks

No-live contract:

```bash
pnpm --filter opencode-anthropic-multi-account test:contract:native
```

Full package checks, in this order:

```bash
pnpm --filter opencode-anthropic-multi-account typecheck
pnpm --filter opencode-anthropic-multi-account build
pnpm --filter opencode-anthropic-multi-account test
```

The bundle contract test loads `dist/index.js`, so `test` needs a prior `build`. From the
repository root, `pnpm turbo run test --filter=opencode-anthropic-multi-account` builds
the package first (a task-specific dependency in `turbo.json`); a bare
`pnpm --filter ... test` does not, and the test fails with a message telling you to build.

Opt-in live acceptance:

```bash
KYOLI_ENABLE_LIVE_OPENCODE_CLAUDE_NATIVE=1 \
KYOLI_CLAUDE_ALLOW_LIVE_MESSAGES=1 \
pnpm --filter opencode-anthropic-multi-account test:live:opencode-claude-native
```

## Related

- [Root README](../../README.md)
- [`opencode-multi-account-core`](../multi-account-core)
- [`@kyoli-gam/provider-claude-code`](../providers/claude-code)
