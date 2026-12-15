# Changelog

## [1.1.0] - 2026-12-15

### Fixed

- the opencode and codex smoke children and their whole process group are always reaped through one shared execFileWithTimeout (B-W7-151 follow-up) (#104)
- scrub registered key material from error text, log entries and the named client-facing error paths (#107)
- the codex-claude bridge hardens its failure paths (AzDO 2966) (#108)
- the sticky-session admin API answers StickySessionCorruptError typed and hashes the corrupt row key (AzDO 2967) (#109)
- the dashboard assets root is validated at startup and the usage response stops its silent paths (AzDO 2968) (#110)
- the pre-push secret scan is scoped to the pushed range (AzDO 2982) (#112)
- gateway bearer-token comparisons are timing-safe (AzDO 3153) (#115)
- the registry-saturated event cannot crash the process on a closed stderr pipe (AzDO 3155) (#116)
- redactValue is work-bounded on shared-reference structures (AzDO 3154) (#117)
- the caller-side App-token mint owns the integer iss, fail-closed (production run 49436184283) (#121)

### Maintenance

- extend the reviewed baseline with the two approved classes in the flat v1.0.8 release commit (#105)
- add CODEOWNERS and a verdict-gate pull request template (#106)
- the host refresh runs through the pool store's shared refresh primitive (AzDO 2940) (#111)
- add the release kit verdict gate caller (AzDO #2979) (#113)
- the caller rides pull_request - pull_request_target is platform-blocked (#114)
- the bot-PR auto-merge rides pull_request behind the author and draft gates (AzDO #3115) (#118)
- the release flow rides the shared kit's pinned machinery and the changesets machinery retires (AzDO #2976) (#119)
- bump the npm_and_yarn group across 1 directory with 2 updates (#120)
- the redos growth ceiling anchors to median-of-5 probes, not single jittery runs (#122)