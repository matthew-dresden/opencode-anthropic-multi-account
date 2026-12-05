---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: an Anthropic account without a uuid can no longer claim a successful re-auth (B-W7-150 closed)

The Anthropic re-auth flow skipped `replaceAccountCredentials` when the account record carried no uuid, yet still printed "re-authenticated successfully" - the freshly minted refresh token was silently dropped while the operator was told it was saved. The flow now fails typed: `ReauthIdentityMissingError` names the account and the missing identity, carries the remediation (delete the account, re-add it to mint a fresh identity, re-run), and the success print fires only after the credential replacement actually happened. A failing replacement still propagates and never reports success.
