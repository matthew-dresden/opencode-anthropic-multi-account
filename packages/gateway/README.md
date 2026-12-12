# @kyoli-gam/gateway

Local HTTP gateway for kyoli Server Mode.

The gateway exposes OpenAI/Anthropic-compatible routes, native Codex backend routes, and
admin routes backed by the kyoli SQLite account pool.

## Routes

| Route | Provider path | Notes |
|---|---|---|
| `GET /health` | local | Gateway health check |
| `GET /v1/models` | local registry | provider-owned model list |
| `GET /backend-api/codex/models` | local registry | Codex CLI model catalog shape |
| `POST /v1/responses` | Codex OAuth pool | Preferred OpenCode Server Mode path for Codex |
| `POST /v1/chat/completions` | Codex OAuth pool | Generic OpenAI-compatible bridge |
| `POST /backend-api/codex/alpha/search` | Codex OAuth pool | Standalone Codex web search |
| `POST /backend-api/codex/memories/trace_summarize` | Codex OAuth pool | Native Codex memory summarization |
| `POST /backend-api/codex/realtime/calls` | Codex OAuth pool | Native Codex WebRTC call creation |
| `POST /backend-api/codex/responses` | Codex OAuth pool | Native Codex backend path |
| `WS /backend-api/codex/responses` | Codex OAuth pool | Native Codex Responses WebSocket relay |
| `POST /backend-api/files` | Codex OAuth pool | Codex file upload URL creation |
| `POST /backend-api/files/{file_id}/uploaded` | Codex OAuth pool | Codex file finalize |
| `POST /v1/messages` | Claude Code OAuth pool | Live generation is opt-in |
| `POST /v1/messages/count_tokens` | Claude Code OAuth pool | Safer Claude smoke path |

Provider-prefixed model IDs are recommended:

```json
{ "model": "openai/gpt-5.3-codex" }
{ "model": "anthropic/claude-sonnet-5" }
```

## 30 seconds

Start through the CLI:

```bash
kyoli login codex
kyoli login claude
kyoli serve
```

Check the gateway:

```bash
curl http://127.0.0.1:2021/health
curl http://127.0.0.1:2021/v1/models
curl http://127.0.0.1:2021/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"openai/gpt-5.3-codex","input":"Say smoke-ok","store":false}'
```

## Admin

Admin routes inspect and manage the local account store:

```bash
curl http://127.0.0.1:2021/admin/accounts/status
curl http://127.0.0.1:2021/admin/accounts/status?provider=codex
curl 'http://127.0.0.1:2021/admin/request-logs?provider=codex&grouped=true&limit=50'
```

`/admin/accounts/status` includes ready, rate-limited, auth-cooldown, disabled,
reauth-required, expired rate-limit, and recent failure buckets.

Set `KYOLI_ADMIN_TOKEN` or config `adminToken` before binding outside localhost:

```bash
curl http://127.0.0.1:2021/admin/accounts/status \
  -H 'authorization: Bearer <token>'
```

## Session affinity key

`createSessionKey` (`@kyoli-gam/core`) picks the first branch that applies:

1. **Header id.** The first non-empty of these request headers, in this order:
   `x-kyoli-session-id`, `x-codex-turn-state`, `x-codex-session-id`,
   `x-codex-conversation-id`, `x-session-id`, `x-client-session-id`, `session_id`,
   `session-id`. The key is `header:<value>`, the value as sent.
2. **Body id.** The first non-empty string of `session_id`, `conversation_id` or
   `thread_id`, read from the top level of the JSON body and then from `metadata`. The key
   is `body:<value>`, the value as sent, except that a value that itself starts with
   `prompt_cache:` is used as the key unchanged (no `body:` prefix). Failing that, the first
   non-empty `prompt_cache_key` or `promptCacheKey` (top level, then `metadata`): the key is
   `prompt_cache:<value>`, the value as sent.
3. **Claude Code first message.** For a model whose text before the first `/` is
   `anthropic` or `claude-code`, and a body whose first `user` message has text (a string,
   or its text blocks joined by a blank line; trimmed; a first user message without text
   skips this branch, later user messages are not read): the key is
   `prompt_cache:claude_first_user:<hash>`. `<hash>` is the first 16 hex characters of the
   SHA-256 of that text, so the key carries no part of the text but is guessable for
   low-entropy text.
4. **Caller fallback.** Otherwise `fallback:<caller>:<model>`. `<caller>` is the first 16 hex
   characters of the SHA-256 of the full `Authorization` header value, or the literal
   `anonymous` when the request has no (or an empty) `Authorization` header (such requests
   share one key per model). `<model>` is the request model, or `unknown-model` when
   the request has no model.

The fallback key contains a hash of the header value and no part of the value itself. The
fingerprint is an unsalted, truncated SHA-256: a client key must be high-entropy, because a
low-entropy one can be recovered by hashing guesses against the 16 hex characters. The ids in
branches 1 and 2 are stored as the client sent them, so a client must not put a credential in
them.

The session key is written to two tables (three columns), and the admin API returns the rows
of both:

| Where | Column or field | Holds |
|---|---|---|
| `sticky_sessions` table (SQLite sticky-session store) | `key` (primary key) | `<provider>:<kind>:<session key>`, so it includes the session key `fallback:<fingerprint>:<model>` |
| `sticky_sessions` table | `session_key` | the session key |
| `request_logs` table (SQLite request-log store) | `session_key` | the session key, after the audit-log write passed the row through `redactValue` (registered credentials replaced) |

The in-memory stores hold the same values until the rows are removed or the process exits.
`GET /admin/sticky-sessions` and `GET /admin/request-logs` return these values. When the log
level is `debug`, the CLI's gateway trace prints the session key in the `console.debug` line of
the six trace events (`selected`, `metadata`, `response`, `retry`,
`credential_unavailable` and `missing`, `packages/cli/src/index.ts`); those lines are not
passed through the scrubber. See [Key material](../multi-account-core/README.md#key-material)
for what the request-log scrubbing covers (and the conservative mode that blanks
`sessionKey` in request-log rows).

Rows persisted under the earlier fallback format (`fallback:<last 12 characters of the
header>:<model>`) are not matched: affinity re-forms on the next request and works for
sessions persisted from this change on. What happens to the old rows differs per place:

- `sticky_sessions` (`key` and `session_key` both hold the old suffix): orphaned, not purged.
  `POST /admin/sticky-sessions/purge` removes rows by age (`maxAgeSeconds`; when it is
  absent the default is 7 days, or 30 minutes when `staleOnly` is `true`; with `staleOnly`
  `true` the purge is also restricted to `prompt_cache` rows, even when `maxAgeSeconds` is
  supplied, unless `kind` overrides it; `provider`, `kind` and `accountId` narrow it), `POST /admin/sticky-sessions/delete` removes
  one row by its `key`, and `POST /admin/sticky-sessions/clear` clears the table.
- `request_logs.session_key`: rows written before this change still hold the old 12-character
  suffix. `POST /admin/sticky-sessions/purge` does not touch them, and the request-log store
  offers `POST /admin/request-logs/clear` as its removal endpoint, which deletes the rows of the store (`clearRequestLogs` takes no filter).

A sticky row whose `updated_at` is not a canonical ISO-8601 timestamp cannot be aged.
`POST /admin/sticky-sessions/purge` deletes the valid expired rows it can, then answers `500`
with a typed error instead of the generic 500: the raw error message carries the row key, and
rows persisted under the earlier fallback format embed the last 12 characters of the bearer
Authorization header. The typed response carries counts and a hash, never the key or the
corrupt value:

```json
{
  "error": {
    "type": "sticky_session_corrupt",
    "message": "<the counts and the remediation steps, no row values>",
    "corruptCount": 1,
    "purged": 3,
    "firstKeyFingerprint": "<16 hex characters: sha256 of the row key, leading portion>"
  }
}
```

`firstKeyFingerprint` is the SHA-256 of the full (untruncated) key, first 16 hex characters.
Match it by hashing the `key` of every row listed by `GET /admin/sticky-sessions` the same way,
then delete the matching row with `POST /admin/sticky-sessions/delete` or rewrite its
`updated_at` as a canonical millisecond ISO-8601 timestamp (the `Date.toISOString()` form).
`GET /admin/sticky-sessions` marks such rows with
`corruptUpdatedAt: true` and reports their number as `corruptUpdatedAtCount`, instead of
silently presenting a corrupt row as fresh (for these rows `isStale` is `false` and
`expiresAt` is `null`, the same values the old silent mapping produced).

## Backpressure

`maxConcurrentRequests` / `KYOLI_MAX_CONCURRENT_REQUESTS` caps local provider-route
concurrency. The default `0` is uncapped. When a positive cap is saturated, the gateway
returns `429 local_overload`; provider account exhaustion remains separate and is handled
by the account executor.

## Related

- [Root README](../../README.md)
- [`@kyoli-gam/cli`](../cli)
- [`@kyoli-gam/core`](../core)
- [`@kyoli-gam/provider-codex-chatgpt`](../providers/codex-chatgpt)
- [`@kyoli-gam/provider-claude-code`](../providers/claude-code)
