import type { AccountRecord, AccountStore } from "@kyoli-gam/core";

/**
 * Applies an enable/disable/pause state change through the store and refuses to
 * let an unapplied update pass as success: the store reports undefined when the
 * account was removed or its credentials changed mid-update, and printing the
 * old name in that case would claim success over a lost write.
 */
export async function updateAccountEnabledState(
  store: AccountStore,
  account: AccountRecord,
  enabled: boolean,
): Promise<AccountRecord> {
  const updated = await store.update(account.id, { enabled });
  if (!updated) {
    throw new Error(
      `Account state update did not apply: ${account.name} (${account.id}) requested=${enabled ? "enabled" : "disabled"}` +
        ` - the account was removed or its credentials changed while updating; run 'kyoli accounts list' and retry.`,
    );
  }
  return updated;
}

/**
 * Resets the rate-limit state of every expired account and refuses to let a
 * per-account reset failure vanish from the report (B-W7-85): the store
 * reports undefined when the account was removed mid-run, and the caller must
 * count, name, and exit-code those failures instead of reporting only the
 * successes as if the whole batch applied.
 */
export interface ResetExpiredRateLimitResult {
  reset: AccountRecord[];
  failed: AccountRecord[];
}

export async function resetExpiredRateLimitAccounts(
  store: AccountStore,
  expired: AccountRecord[],
  options: { enable?: boolean } = {},
): Promise<ResetExpiredRateLimitResult> {
  const reset: AccountRecord[] = [];
  const failed: AccountRecord[] = [];
  for (const account of expired) {
    const updated = await store.resetState(account.id, { enable: options.enable ?? false });
    if (updated) reset.push(updated);
    else failed.push(account);
  }
  return { reset, failed };
}
