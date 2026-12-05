---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: Codex WebSocket relay failures surface typed and terminal, never dropped frames or silent hangs

The Codex WebSocket relay invoked its upstream event handlers with void, so a handler rejection (a downstream send failing because the client transport died, an account-store write throwing mid-relay) died as a silent unhandled rejection with the in-flight frame dropped and no failure signal anywhere (B-W7-42). Every relay handler rejection now surfaces typed through the provider trace channel carrying the failing handler and the underlying error message, so a dropped frame is observable instead of silent. The replay path also hung silently when every account was dead: a startup failure retired the current upstream and excluded its account, the failover loop found nothing left, and the relay returned as if the frame were handled - no terminal envelope, no close, the downstream client left waiting forever (B-W7-43). The exhausted-failover arm now terminates the relay downstream with the typed upstream_unavailable error envelope (the same vocabulary the initial-open path already uses) followed by a 1011 close, and the raw upstream failure frame is never forwarded past the terminal envelope.
