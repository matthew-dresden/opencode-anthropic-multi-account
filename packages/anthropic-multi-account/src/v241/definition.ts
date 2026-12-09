import { AccountStore } from "../accounts/store";
import { deliverLogWithStderrFallback } from "../shared/log-delivery";
import { createAuthorize, createRefresh } from "./authorize";
import { resolveV241Client } from "./client";
import { HostContractError } from "./errors";
import { registerIntegrationMethod } from "./integration-registration";
import { createPoolAccessors, registerRequestSeam } from "./request-seam";
import { seedPoolFromStoredCredential } from "./seed";
import { createCoexistenceCheck, clientLog, defaultListIntegrations } from "./coexistence";
import type { PluginContext } from "./types";
import { errorMessage } from "opencode-multi-account-core";

/**
 * opencode 2.4.x plugin definition (verified against 2.4.5).
 *
 * The loader validates exactly this shape (opencode-core/src/plugin/module.ts):
 * `{ id: string, setup: function }`. The promise adapter ignores v1-style hooks
 * objects returned from `setup` (only a returned function is treated as cleanup;
 * opencode-plugin/plugin/src/promise/adapter.ts), so `setup` wires everything through
 * the ctx domains instead of returning hooks.
 */
export const v241Definition = {
  id: "anthropic-multi-account",
  setup: async (ctx: PluginContext): Promise<void> => {
    // The host client when the ctx exposes one, otherwise a stderr-backed client:
    // every log and auth-sync channel below is real, never a no-op.
    const client = resolveV241Client(ctx);

    // OAuth connect method on the "anthropic" integration, backed by the existing
    // PKCE/exchange/refresh machinery (authorize.ts).
    await registerIntegrationMethod(ctx, {
      authorize: createAuthorize({ client }),
      refresh: createRefresh({ client }),
    });

    // Header injection + 401/429 rotation over the pool (lazy pool accessors).
    await registerRequestSeam(ctx, createPoolAccessors({ client }));

    // Seed the pool from the stored auth.json credential when the pool is empty
    // (pre-existing owner logins); the 2.4.x authorize flow writes the pool itself.
    await seedPoolFromStoredCredential(new AccountStore());

    // Warn loudly if an API-key credential coexists with the pool on the anthropic
    // integration (paid-billing risk). A failing check (the listing rejects or no longer
    // matches the host shape) is logged at error level with its remediation and does not
    // block activation: the plugin still serves the pool, and the operator is told the
    // coexistence check did not run.
    try {
      await createCoexistenceCheck({
        listIntegrations: defaultListIntegrations(ctx),
        log: clientLog(client),
      })();
    } catch (error) {
      const cause = error instanceof HostContractError
        ? errorMessage(error)
        : `${error instanceof Error ? `${error.name}: ${errorMessage(error)}` : errorMessage(error)}. `
          + "Remediation: restore the host's integration listing or upgrade the plugin";
      await deliverLogWithStderrFallback(client, {
        level: "error",
        message: `The API-key coexistence check did not run (${cause}). Until it runs, an API-key credential on the anthropic integration goes unflagged.`,
      });
    }
  },
};
