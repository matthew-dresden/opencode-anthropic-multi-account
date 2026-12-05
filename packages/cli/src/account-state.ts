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
