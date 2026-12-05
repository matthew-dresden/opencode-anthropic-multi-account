---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the claude-code provider's twelve silent degradations surface typed and loud (B-W7-93..104 closed)

A failed claude --version probe labeled fingerprints with the bundled version; it now reports unknown, and the UA/billing surfaces declare unknown instead of fabricating. A set-but-missing KYOLI_CLAUDE_CODE_PATH silently dropped to PATH scan; it fails typed. A corrupt-cache quarantine and a chmod failure silently swapped valid data for the bundled fallback; both fail typed (ENOENT stays a legitimate null). A probe failure was reported as drifted:false with no unknown marking; DriftResult now carries driftKnown. An unseeded CLI version shipped a per-request random CCH header; the placeholder doctrine holds and the deterministic stamp fills the seeded case. A corrupt ~/.claude.json yielded a per-restart random device identity; it fails typed. The token endpoint's non-JSON error body lost the invalid_grant reason; the typed error now carries the OAuth reason. The capture-server 500 names the parse failure. A capture-evidence write failure no longer discards a successful extraction. The drift-check spawn failure surfaces loud while preserving the inconclusive contract. The bundled fingerprint's client-identity fields are startup-validated - a broken asset fails typed instead of fabricating a plausible-wrong client identity on every request.
