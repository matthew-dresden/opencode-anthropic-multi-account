---
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the admin API fails closed and an outbound transform failure never leaks the original body (B-W7-11/B-W7-12 closed)

The gateway's admin authorization failed open: an unset KYOLI_ADMIN_TOKEN silently disabled ALL /admin/* authorization and served the admin API to anyone. The admin API is now disabled without a configured token - /admin/* requests are answered with a typed 503 admin_token_not_configured naming the remediation - and a configured token behaves exactly as before (401 over a wrong token, 200 over the correct bearer or x-kyoli-admin-token header). The CLI's missing-token warning now says the routes are disabled, not unprotected.

The anthropic runtime's outbound body transform swallowed every failure and sent the original UNTRANSFORMED body upstream - no masking, no client identity, and a response reverse lookup that could never match. A transform failure now fails the request typed (a 500 internal_error whose message names the transform failure); the original body never reaches the upstream, and well-formed requests transform exactly as before.
