import { describe, expect, test, vi } from "vitest";
import type { ManagedAccount } from "../src/types";

// B-W7-144 consumer wiring: the menus must convert a confirm
// cancellation (escape/SIGINT -> select null -> ConfirmCancelledError)
// into their cancel actions. These tests drive the REAL menus through
// the two select seams - the menu's own shim (menu choices) and the
// core select underneath the real confirm (confirm choices). The judge
// demonstrated that removing the menu's catch leaves every unit-level
// suite green; only this consumer level catches it.
const menuSelectMock = vi.fn();
const confirmSelectMock = vi.fn();

vi.doMock("../src/ui/select", () => ({
  select: menuSelectMock,
}));

vi.doMock("../../multi-account-core/src/ui/select", () => ({
  select: confirmSelectMock,
}));

const { showAuthMenu, showManageAccounts } = await import("../src/ui/auth-menu");

function createAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    index: 0,
    refreshToken: "refresh-token",
    addedAt: Date.now(),
    lastUsed: Date.now(),
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    email: "user@example.com",
    uuid: "acct-uuid-1",
    ...overrides,
  };
}

describe("B-W7-144: a cancelled delete-all never leaves the auth menu as a deletion decision", () => {
  test("escape/SIGINT on the delete-all confirm aborts the menu to cancel", async () => {
    menuSelectMock.mockReset();
    confirmSelectMock.mockReset();
    menuSelectMock.mockReturnValueOnce(Promise.resolve({ type: "delete-all" })); // main menu
    confirmSelectMock.mockReturnValueOnce(Promise.resolve(null)); // confirm -> cancellation

    const action = await showAuthMenu([createAccount()]);

    expect(action).toEqual({ type: "cancel" });
    expect(menuSelectMock).toHaveBeenCalledTimes(1);
    expect(confirmSelectMock).toHaveBeenCalledTimes(1);
  });

  test("the guard: an explicit Yes is the only path to the delete-all action", async () => {
    menuSelectMock.mockReset();
    confirmSelectMock.mockReset();
    menuSelectMock.mockReturnValueOnce(Promise.resolve({ type: "delete-all" }));
    confirmSelectMock.mockReturnValueOnce(Promise.resolve(true));

    const action = await showAuthMenu([createAccount()]);

    expect(action).toEqual({ type: "delete-all" });
  });
});

describe("B-W7-144: a cancelled delete-account never leaves the details menu as a deletion decision", () => {
  test("escape/SIGINT on the delete confirm surfaces the details cancel action", async () => {
    menuSelectMock.mockReset();
    confirmSelectMock.mockReset();
    const account = createAccount();
    menuSelectMock
      .mockReturnValueOnce(Promise.resolve(account)) // manage: pick account
      .mockReturnValueOnce(Promise.resolve("delete")); // details: delete
    confirmSelectMock.mockReturnValueOnce(Promise.resolve(null)); // confirm -> cancellation

    const result = await showManageAccounts([account]);

    expect(result).toEqual({ action: "cancel", account });
    expect(menuSelectMock).toHaveBeenCalledTimes(2);
    expect(confirmSelectMock).toHaveBeenCalledTimes(1);
  });

  test("the guard: an explicit No still loops the details menu instead of aborting", async () => {
    menuSelectMock.mockReset();
    confirmSelectMock.mockReset();
    const account = createAccount();
    menuSelectMock
      .mockReturnValueOnce(Promise.resolve(account))
      .mockReturnValueOnce(Promise.resolve("delete"))
      .mockReturnValueOnce(Promise.resolve("back")); // looped details menu
    confirmSelectMock.mockReturnValueOnce(Promise.resolve(false)); // confirm -> explicit No

    const result = await showManageAccounts([account]);

    expect(result).toEqual({ action: "back", account });
    expect(menuSelectMock).toHaveBeenCalledTimes(3);
    expect(confirmSelectMock).toHaveBeenCalledTimes(1);
  });
});
