import { METHOD_ID } from "./integration-registration";
import type { CredentialOAuth } from "./types";

/**
 * The "no current credential" seed for `AccountManager.create`. `initialize` seeds
 * `currentAuth` as a bare account on an empty store when its refresh token is set,
 * which would dedupe a later `addAccount` and lose the email/metadata
 * (multi-account-core account-manager initialize); an empty refresh token keeps the
 * manager a pure view of the pool store. A fresh object per call: the manager receives
 * it by reference.
 */
export function createEmptyPoolAuth(): CredentialOAuth {
  return {
    type: "oauth",
    methodID: METHOD_ID,
    refresh: "",
    access: "",
    expires: 0,
  };
}
