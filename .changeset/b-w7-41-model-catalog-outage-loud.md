---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: Codex model-catalog failures surface typed, never masked as an empty success (the outage masking closed)

The Codex provider's model-catalog fetch collapsed every failure mode into a successful empty list: a network-level request failure was swallowed and returned ok with zero models, any non-401/403 HTTP failure (a 5xx outage, a gateway error page) was swallowed the same way, and an unparseable JSON body was swallowed into an empty catalog. All three reached the model list as if the upstream had deliberately reported no models, so a real outage was served as the silent verified-fallback catalog with no failure signal (B-W7-41). All three now surface typed instead: a request that cannot complete throws the typed codex_model_catalog_network_error with the underlying failure as its cause, a non-401/403 HTTP failure throws the typed codex_model_catalog_error carrying the upstream status and its error message (the same reading the 401/403 arm already performs), and an unparseable body throws codex_model_catalog_unparseable with the parse error as its cause. The 401/403 arm keeps its exact prior semantics (typed access error feeding the next-account retry), and a 200 that parses cleanly but lists no models remains a legitimate empty catalog served through the verified-fallback posture, since a parseable response is upstream deliberately closing the catalog.
