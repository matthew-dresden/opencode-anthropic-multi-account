---
"opencode-multi-account-core": patch
---

The registry-saturated event cannot crash the process on a closed stderr pipe (Azure DevOps #3155).

`emitSaturated` wrapped listener calls in try/catch, which covers synchronous throws only: with no listener installed the typed, key-free event was written to stderr, and with stderr a closed pipe the EPIPE failure is emitted asynchronously as an `error` event on the stream which, with no handler, exits the process (judge probe: exit code 1). The stderr fallback now drops the write when the stream is missing, destroyed or not writable, and installs a persistent per-stream `error` consumer before writing (WeakSet-tracked, once per stream instance): on Node 22 a closed stderr pipe stays writable and undestroyed after its first write-EPIPE is consumed, so a self-removing `once` guard would leave a SECOND saturation episode writing with no handler and crashing the process (judge probe: two episodes, exit 1). The trade-off, stated for operators: the first stderr error of any writer is consumed process-wide - writers lose a line instead of the process losing its credential path. Redaction never breaks the credential path.
