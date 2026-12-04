---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the dead second transform entry point (with its silent failure path) is removed (B-W7-13 closed)

transformRequestBodyWithLookup / transformRequestBody / extractRequestToolMaskMap were exported second entry points carrying the same swallow-the-failure path the live runtime transform had (closed in B-W7-12) - with zero production callers (verified repo-wide). The superseded wrappers are deleted outright; the request-transform test rows now compose the surviving exported mechanisms (buildUpstreamRequest + applyRequestToolMasking) directly, preserving every assertion.
