---
"opencode-anthropic-multi-account": patch
---

The v241 host refresh runs through the pool store's shared refresh primitive instead of a hand-rolled store read/write (Azure DevOps #2940).

`createRefresh` previously looked the account up by refresh token and applied the refresh patch with a plain `mutateAccount`: no directory lock and no credential-snapshot guard, so two concurrent refreshes could double-consume the same server-side refresh token and a pool that rotated its own copy while a refresh was on the wire got clobbered by the loser's patch. The refresh now runs through `AccountStore.refreshAccountCredentials` - the same primitive the runtime's proactive refresh queue uses - which is directory-locked and credential-snapshot-matched: a pool that rotated mid-flight yields the pool's newer credential to the host instead of the stale call's patch, and a pool entry that disappears while the refresh is in flight still fails typed with its remediation.

`loadManagerFromDisk` in the auth-ux handler now uses the shared `createEmptyPoolAuth` builder instead of a hand-rolled empty-auth literal - one empty-auth shape in the codebase, carrying the plugin `methodID` the 2.4.x schema expects.

`CODE_MODE_REDIRECT_URI` carries a documented note: it is a constant because the fork's detected OAuth config exposes no redirect field (`clientId`, `authorizeUrl`, `scopes` only), and the token exchange must receive the identical value.
