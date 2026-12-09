import type { PluginClient } from "../shared/types";
import { HostContractError } from "./errors";
import type { PluginContext } from "./types";
import { scrub } from "opencode-multi-account-core";

const STDERR_PREFIX = "[anthropic-multi-account]";

/**
 * The channels the shared runtime (AccountManager, refresh routine) needs, backed by
 * stderr: used when the 2.4.x host context exposes no client. Every channel emits a
 * visible line - none is a no-op, so a log or sync that cannot reach the host is
 * never lost.
 */
export function createStderrClient(): PluginClient {
  return {
    auth: {
      set: async (params) => {
        process.stderr.write(
          `${STDERR_PREFIX} warn: the host exposes no auth channel; the credential sync for "${params.path.id}" was not delivered `
            + "(the host stores the credential returned by the authorize and refresh callbacks)\n",
        );
      },
    },
    tui: {
      showToast: async (params) => {
        process.stderr.write(`${STDERR_PREFIX} ${params.body.variant}: ${scrub(params.body.message)}\n`);
      },
    },
    app: {
      log: async (params) => {
        process.stderr.write(`${STDERR_PREFIX} ${params.body.level}: ${scrub(params.body.message)}\n`);
      },
    },
  };
}

const REQUIRED_CLIENT_CHANNELS = [
  ["app", "log"],
  ["auth", "set"],
  ["tui", "showToast"],
] as const;

/**
 * The plugin client for the v2.4.x plane: the host client when the ctx exposes one
 * (validated against the channels the runtime calls), otherwise a stderr-backed client.
 */
export function resolveV241Client(ctx: PluginContext): PluginClient {
  const host: unknown = ctx.client;
  if (host === undefined) return createStderrClient();

  const record = host as Record<string, Record<string, unknown> | undefined> | null;
  for (const [domain, method] of REQUIRED_CLIENT_CHANNELS) {
    if (typeof record?.[domain]?.[method] !== "function") {
      throw new HostContractError(
        "v241 plugin client",
        `ctx.client.${domain}.${method} is not a function`,
        "the host exposed a ctx.client that lacks the app.log, auth.set, or tui.showToast channel this plugin calls; "
          + "upgrade the plugin or the host so the shapes agree, or omit ctx.client to use the stderr-backed client",
      );
    }
  }
  return host as PluginClient;
}
