---
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: a corrupt accounts store fails closed and never destroys stored credentials

The account store previously replaced a corrupt or unreadable accounts file with empty storage and wrote it back — destroying all stored credentials on disk. The store now fails closed with a typed CorruptStorageError (naming the file, the reason class, and the remediation) on every load and save path; no path overwrites a corrupt file with empty storage. The optional backupOnCorrupt flag preserves the corrupt bytes in a sidecar .corrupt.timestamp.bak (at the store's owner-only mode, retained to a bounded set) before the typed failure. The clear()/delete-all path read-first guards so a corrupt file refuses even there.
