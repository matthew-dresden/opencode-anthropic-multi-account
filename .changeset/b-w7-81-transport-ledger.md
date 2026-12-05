---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"@kyoli-gam/provider-codex-chatgpt": patch
---

A signal-less non-ok upstream response with transport-class status (>= 500, outside 401/403/429) now records a transport-classified failure in the account ledger (B-W7-81); the response still propagates to the caller unchanged. Deliberately-benign compact verdicts (masked previous_response_not_found, budget exhaustion) now carry explicit neutral signals and the transport ledger respects them; real transport failures still record.
