---
"opencode-multi-account-core": patch
"opencode-codex-multi-account": patch
"opencode-anthropic-multi-account": patch
---

Fix: toast delivery failures, sticky-key parse fallbacks, and confirm cancels surface typed instead of vanishing or masquerading as "No" (B-W7-142, B-W7-143, B-W7-144).

Three silent-failure mediums. `showToast` swallowed TUI delivery failures in a bare empty catch (duplicated in all three packages), so a toast that never reached the TUI left no trace; the failure is now named on the client's app log channel — the `quiet_mode` opt-out gate is unchanged (pinned contract). The executor's `extractFirstUserTextFromBody` returned `undefined` on a sticky-key parse failure, silently degrading to the session-id header fallback; the parse failure is now announced on the loud channel before the fallback applies — the fallback priority is unchanged (pinned contract). `confirm` resolved `null` select results (escape, SIGINT) as an explicit "No", so a cancellation masqueraded as a decision; it now throws a typed `ConfirmCancelledError`, and all four consumer sites (the delete-all and delete-account confirms in the anthropic and codex auth menus) abort to their cancel actions instead of recording a "No".
