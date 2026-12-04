---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: a failed account-store persist never claims success (the OAuth fallback catch-empty twins closed)

The OAuth fallback persist previously swallowed the account-store write failure in a best-effort catch while the caller printed "Account saved." - claiming success for a credential that was never stored: the minted refresh token was dropped, the user believed the account was stored, and the next auth failed with no stored credential (B-W7-05, B-W7-06). The fallback persist now returns a typed outcome; on a store write failure (including the store's typed CorruptStorageError on a corrupt store, which rides the cause chain) the caller raises a typed PersistFallbackError carrying the account identity, the store's sanitized operator-facing message, and the partial-failure remediation (the token was minted but not stored; re-run the login, repairing the store first if it is corrupt) instead of the success print. The success print fires only after the write succeeds.
