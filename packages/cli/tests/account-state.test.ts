import { describe, expect, it } from "vitest";
import { MemoryAccountStore, type AccountStore } from "@kyoli-gam/core";
import { updateAccountEnabledState } from "../src/account-state";

async function createAccount(name: string) {
  const store = new MemoryAccountStore();
  const account = await store.create({
    provider: "codex",
    kind: "oauth",
    name,
    credentials: {
      accessToken: `access-token-${name}`,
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
