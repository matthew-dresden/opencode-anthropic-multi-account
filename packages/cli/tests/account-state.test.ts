import { describe, expect, it, vi } from "vitest";
import { MemoryAccountStore, type AccountRecord, type AccountStore } from "@kyoli-gam/core";
import { resetExpiredRateLimitAccounts, updateAccountEnabledState } from "../src/account-state";

async function createAccount(name: string) {
  const store = new MemoryAccountStore();
  const account = await store.create({
    provider: "codex",
    kind: "oauth",
    name,
    credentials: {
      accessToken: `access-token-${name.replaceAll(" ", "-")}`,
      expiresAt: Date.now() + 3_600_000,
    },
  });
  return { store, account };
}

function storeWhoseUpdateNeverApplies(): AccountStore {
  return {
    update: async () => undefined,
  } as unknown as AccountStore;
}

describe("updateAccountEnabledState", () => {
  it("fails typed when the store update does not apply", async () => {
    const { account } = await createAccount("Vanishing account");
    const store = storeWhoseUpdateNeverApplies();

    await expect(updateAccountEnabledState(store, account, true)).rejects.toThrow(
      new RegExp(`did not apply.*\\(${account.id}\\)`),
    );
    await expect(updateAccountEnabledState(store, account, true)).rejects.toThrow(/requested=enabled/);
  });

  it("names the disabled request in the failure", async () => {
    const { account } = await createAccount("Pausing account");
    const store = storeWhoseUpdateNeverApplies();

    await expect(updateAccountEnabledState(store, account, false)).rejects.toThrow(/requested=disabled/);
  });

  it("carries remediation in the failure", async () => {
    const { account } = await createAccount("Remediation account");
    const store = storeWhoseUpdateNeverApplies();

    await expect(updateAccountEnabledState(store, account, true)).rejects.toThrow(
      /kyoli accounts list/,
    );
  });

  it("returns the applied record and never throws when the store applies the update", async () => {
    const { store, account } = await createAccount("Real account");

    const updated = await updateAccountEnabledState(store, account, false);

    expect(updated.enabled).toBe(false);
    const reread = await store.get(account.id);
    expect(reread?.enabled).toBe(false);
  });
});

describe("resetExpiredRateLimitAccounts", () => {
  it("B-W7-85: partitions per-account reset failures instead of dropping them from the count", async () => {
    const store = new MemoryAccountStore();
    const kept = await store.create({
      provider: "codex",
      kind: "oauth",
      name: "Resets cleanly",
      credentials: { accessToken: "stub-access-token-a", expiresAt: Date.now() + 3_600_000 },
    });
    const vanishing = await store.create({
      provider: "codex",
      kind: "oauth",
      name: "Vanishes mid-reset",
      credentials: { accessToken: "stub-access-token-b", expiresAt: Date.now() + 3_600_000 },
    });
    const deletingStore: AccountStore = {
      ...store,
      resetState: async (id: string) => (id === vanishing.id ? undefined : await store.resetState(id)),
    } as unknown as AccountStore;

    const result = await resetExpiredRateLimitAccounts(deletingStore, [kept, vanishing], {});

    expect(result.reset.map((account) => account.id)).toEqual([kept.id]);
    expect(result.failed.map((account) => account.id)).toEqual([vanishing.id]);
  });

  it("reports every account as failed when the store applies none", async () => {
    const first = { id: "acct_stub_1", name: "First failure" } as AccountRecord;
    const second = { id: "acct_stub_2", name: "Second failure" } as AccountRecord;
    const failingStore: AccountStore = {
      resetState: async () => undefined,
    } as unknown as AccountStore;

    const result = await resetExpiredRateLimitAccounts(failingStore, [first, second], {});

    expect(result.reset).toEqual([]);
    expect(result.failed.map((account) => account.id)).toEqual([first.id, second.id]);
  });

  it("passes the enable flag through to the store reset", async () => {
    const store = new MemoryAccountStore();
    const account = await store.create({
      provider: "codex",
      kind: "oauth",
      name: "Re-enabled on reset",
      credentials: { accessToken: "stub-access-token-c", expiresAt: Date.now() + 3_600_000 },
    });
    const resetState = vi.spyOn(store, "resetState");

    const result = await resetExpiredRateLimitAccounts(store, [account], { enable: true });

    expect(result.failed).toEqual([]);
    expect(resetState).toHaveBeenCalledWith(account.id, { enable: true });
    expect(result.reset[0]?.enabled).toBe(true);
  });

  it("resets nothing and fails nothing for an empty expiry list", async () => {
    const store = new MemoryAccountStore();

    const result = await resetExpiredRateLimitAccounts(store, [], {});

    expect(result.reset).toEqual([]);
    expect(result.failed).toEqual([]);
  });
});
