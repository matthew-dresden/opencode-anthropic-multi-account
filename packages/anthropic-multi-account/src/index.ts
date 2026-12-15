import type { Plugin } from "@opencode-ai/plugin";
import { composeClaudeCodeBillingSystemEntry } from "@kyoli-gam/provider-claude-code/opencode";
import {
  CascadeStateManager,
  createOpenCodeNativeAuthMethods,
  createOpenCodeNativeAuthLoader,
  createOpenCodeNativePluginLifecycle,
  errorMessage,
  zeroCostProviderModels,
  loadPoolChainConfig,
  migrateFromAuthJson,
  PoolManager,
  type PoolChainConfig,
} from "opencode-multi-account-core";
import { AccountManager } from "./accounts/manager";
import { executeWithAccountRotation } from "./runtime/executor";
import { handleAuthorize } from "./auth-ux/handler";
import { loadConfig } from "./shared/config";
import { ProactiveRefreshQueue } from "./accounts/proactive-refresh";
import { AccountStore } from "./accounts/store";
import { AccountRuntimeFactory } from "./runtime/factory";
import { debugLog, getAccountLabel } from "./shared/utils";
import { isServedProviderId } from "./runtime/pool-binding";
import { ANTHROPIC_OAUTH_ADAPTER } from "./shared/constants";
import { claudeCodeIntegration } from "./claude-code";
import {
  getBetaHeader,
  getPerRequestHeaders,
  getStaticHeaders,
  orderHeadersForOutbound,
} from "./request/headers";
import {
  getClientOutputEffort,
  getUpstreamSessionId,
  OPENCODE_OUTPUT_EFFORT_HEADER,
  readOpenCodeVariantEffort,
  type OutputEffortValue,
} from "./request/upstream-request";
import { syncBootstrapAuth } from "./oauth/bootstrap";
import { deliverLogWithStderrFallback } from "./shared/log-delivery";
import { getSessionId, startHeartbeat } from "./session-heartbeat";
import type { ManagedAccount, PluginClient } from "./shared/types";
import { ingestProviderModelsCapabilities, readProviderModels } from "./model/capabilities";

if (process.env.CLAUDE_MULTI_ACCOUNT_TRACE_PLUGIN === "1") {
  console.error("[anthropic-multi-account] module loaded");
}

// B-W7-120 (the 143 bar): the byte-length probe stringifies the hostile
// input defensively - if the probe itself fails on the same input, the
// length degrades to "unknown" in the emitted message; nothing of the
// payload is ever read or named.
function firstUserTextInputByteLength(input: Record<string, unknown>): number | "unknown" {
  try {
    return Buffer.byteLength(JSON.stringify(input) ?? "", "utf-8");
  } catch {
    return "unknown";
  }
}

function extractFirstUserText(
  input: Record<string, unknown>,
  onParseFailure?: (error: unknown, inputByteLength: number | "unknown") => void,
): string {
  try {
    const raw = input as { messages?: unknown; request?: { messages?: unknown } };
    const messages = (raw.messages ?? raw.request?.messages) as
      Array<{ role?: string; content?: string | Array<{ type?: string; text?: string }> }> | undefined;
    if (!Array.isArray(messages)) return "";
    for (const msg of messages) {
      if (msg.role !== "user") continue;
      if (typeof msg.content === "string") return msg.content;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === "text" && block.text) return block.text;
        }
      }
    }
  } catch (error) {
    // B-W7-120: a parse failure used to collapse into "" with zero trace.
    // The empty-string fallback stays the non-fatal contract (pinned);
    // the silence does not - the failure surfaces through the callback.
    onParseFailure?.(error, firstUserTextInputByteLength(input));
  }
  return "";
}

function composeBillingSystemEntry(firstUserMessage: string, version: string): string {
  return composeClaudeCodeBillingSystemEntry(firstUserMessage, version);
}

function prependMissingSystemEntries(output: { system?: string[] }, entries: string[]): void {
  output.system ??= [];

  for (const entry of entries.toReversed()) {
    if (entry && !output.system.includes(entry)) {
      output.system.unshift(entry);
    }
  }
}

function applyOrderedHeaders(
  output: { headers: Record<string, string> },
  headers: Record<string, string>,
): void {
  const orderedHeaders = orderHeadersForOutbound(headers);
  output.headers = Array.isArray(orderedHeaders)
    ? Object.fromEntries(orderedHeaders)
    : orderedHeaders;
}

function getMessageVariant(input: { message?: { model?: Record<string, unknown> } }): unknown {
  return input.message?.model?.variant;
}

function isAnthropicChatHook(input: {
  provider?: { info?: { id?: string } };
  model?: { providerID?: string };
}): boolean {
  // The plugin's lane is the base id exactly plus the anthropic-* instance ids
  // (AzDO #3125): the estate's pool mode declares one provider instance per
  // pool, and every instance rides this plugin's hooks.
  return isServedProviderId(ANTHROPIC_OAUTH_ADAPTER.authProviderId, input.provider?.info?.id)
    || isServedProviderId(ANTHROPIC_OAUTH_ADAPTER.authProviderId, input.model?.providerID);
}

export const ClaudeMultiAuthPlugin: Plugin = async (ctx) => {
  if (process.env.CLAUDE_MULTI_ACCOUNT_TRACE_PLUGIN === "1") {
    console.error("[anthropic-multi-account] plugin function called");
  }

  const { client } = ctx as unknown as { client: PluginClient } & Record<string, unknown>;

  await loadConfig();

  const requestProfile = claudeCodeIntegration.loadRequestProfile();
  const template = requestProfile.template;
  const { identity: claudeIdentity, readFailures: claudeIdentityReadFailures }
    = claudeCodeIntegration.loadIdentityWithFailures();
  if (claudeIdentityReadFailures.length > 0) {
    // Fail loud (B-W7-55): unreadable ~/.claude.json candidates used to
    // collapse silently into the empty identity, disabling the heartbeat and
    // degrading account identity continuity with no signal anywhere. The
    // unreadable candidates surface at error level naming each path; the
    // plugin still proceeds (an empty identity stays the non-fatal contract).
    const failureSummary = claudeIdentityReadFailures
      .map((failure) => `${failure.path} (${failure.cause})`)
      .join("; ");
    // B-W7-124: the delivery rejection now re-emits to stderr - the
    // identity-read-failure log cannot vanish.
    void deliverLogWithStderrFallback(client, {
      level: "error",
      message: `Claude identity files could not be read; the session heartbeat stays disabled and identity continuity degrades until they are readable: ${failureSummary}`,
    });
  }
  const claudeCodeVersion = template.cc_version ?? requestProfile.cliVersion;
  const upstreamAgentIdentity = template.agent_identity;
  const upstreamSystemPrompt = template.system_prompt;

  let heartbeatHandle: { stop(): void } | null = null;
  let heartbeatToken: string | null = null;
  let heartbeatSessionId: string | null = null;
  const outputEffortBySession = new Map<string, OutputEffortValue>();

  const stopHeartbeat = (): void => {
    heartbeatHandle?.stop();
    heartbeatHandle = null;
    heartbeatToken = null;
    heartbeatSessionId = null;
  };

  const getHeartbeatDeviceId = (account: Pick<ManagedAccount, "deviceId"> | null | undefined): string =>
    account?.deviceId || claudeIdentity.deviceId;

  const ensureHeartbeat = (
    accessToken: string | undefined,
    account?: Pick<ManagedAccount, "deviceId"> | null,
  ): void => {
    const deviceId = getHeartbeatDeviceId(account);
    if (!accessToken || !deviceId) {
      stopHeartbeat();
      return;
    }

    const sessionId = getSessionId();

    if (heartbeatHandle && heartbeatToken === accessToken && heartbeatSessionId === sessionId) {
      return;
    }

    stopHeartbeat();
    heartbeatToken = accessToken;
    heartbeatSessionId = sessionId;
    heartbeatHandle = startHeartbeat({
      sessionId,
      deviceId,
      accessToken,
      // Fail loud (B-W7-52): persistent heartbeat failures (including
      // post-revocation 401s) surface through the client log; individual
      // failures still never propagate to callers.
      client,
    });
  };

  const startupDrift = claudeCodeIntegration.detectDrift(template);
  if (startupDrift.drifted) {
    // B-W7-124: the delivery rejection now re-emits to stderr - the
    // startup-drift log cannot vanish.
    void deliverLogWithStderrFallback(client, {
      level: "warn",
      message: startupDrift.message,
      extra: {
        cachedVersion: startupDrift.cachedVersion,
        installedVersion: startupDrift.installedVersion,
      },
    });
  }

  const compat = claudeCodeIntegration.checkCompat();
  if (compat.status !== "ok" && compat.status !== "unknown") {
    // B-W7-124: the delivery rejection now re-emits to stderr - the
    // compat-check log cannot vanish.
    void deliverLogWithStderrFallback(client, {
      level: "warn",
      message: compat.message,
      extra: {
        installedVersion: compat.installedVersion,
        range: compat.range,
      },
    });
  }

  void claudeCodeIntegration.refreshLiveFingerprint({ silent: true })
    .then((refreshedTemplate) => {
      const refreshedDrift = claudeCodeIntegration.detectDrift(refreshedTemplate ?? template);
      if (!refreshedDrift.drifted) {
        return;
      }

      // B-W7-124: the delivery rejection now re-emits to stderr - the
      // refreshed-drift log cannot vanish.
      return deliverLogWithStderrFallback(client, {
        level: "warn",
        message: refreshedDrift.message,
        extra: {
          cachedVersion: refreshedDrift.cachedVersion,
          installedVersion: refreshedDrift.installedVersion,
        },
      });
    })
    .catch((error) => {
      // Fail loud (B-W7-57): a failed live fingerprint refresh used to be a
      // debug-only footnote, leaving the stale bundled fingerprint template
      // in force with no signal anywhere. The failure surfaces at error
      // level naming the consequence; the stale template stays in force
      // (that remains the non-fatal contract).
      // B-W7-124: the delivery rejection now re-emits to stderr - the
      // fingerprint-refresh-failure log cannot vanish.
      void deliverLogWithStderrFallback(client, {
        level: "error",
        message: "live fingerprint refresh failed; the stale bundled fingerprint template remains in force",
        extra: {
          error: errorMessage(error),
        },
      });
    });

  const store = new AccountStore();
  const syncBootstrapAuthForPhase = async (phase: "plugin-init" | "loader-recovery"): Promise<boolean> => {
    try {
      const synced = await syncBootstrapAuth(client, store);
      debugLog(client, "Bootstrap auth sync completed", { phase, synced });
      return synced;
    } catch (error) {
      // Fail loud (B-W7-49): a bootstrap auth sync failure is never a
      // debug-only footnote - the plugin would proceed with zero synced
      // accounts and no signal anywhere. The failure is surfaced at error
      // level naming the phase; the plugin still proceeds (returning false
      // stays the non-fatal contract).
      // B-W7-124: the delivery rejection now re-emits to stderr - the
      // bootstrap-sync-failure log cannot vanish.
      void deliverLogWithStderrFallback(client, {
        level: "error",
        message: `bootstrap auth sync failed (${phase}); the plugin proceeds without synced accounts`,
        extra: {
          phase,
          error: errorMessage(error),
        },
      });
      return false;
    }
  };

  await syncBootstrapAuthForPhase("plugin-init");

  let poolManager: PoolManager | null = null;
  let cascadeStateManager: CascadeStateManager | null = null;
  let poolChainConfig: PoolChainConfig = { pools: [], chains: [] };

  async function ensurePoolInfrastructure(): Promise<void> {
    poolChainConfig = await loadPoolChainConfig();

    poolManager ??= new PoolManager();
    poolManager.loadPools(poolChainConfig.pools);
    cascadeStateManager ??= new CascadeStateManager();
  }

  const lifecycle = createOpenCodeNativePluginLifecycle({
    store,
    client,
    managerClass: AccountManager,
    createRuntimeFactory: () => new AccountRuntimeFactory(store, client, claudeIdentity),
    createRefreshQueue: (_client, _store, onInvalidate) =>
      new ProactiveRefreshQueue(client, store, (uuid) => {
        onInvalidate(uuid);
        void lifecycle.getManager()?.refresh();
      }),
    executeWithAccountRotation: async (activeManager, activeRuntimeFactory, _client, input, init, providerID) => {
      const activeAccount = activeManager.getActiveAccount();
      ensureHeartbeat(activeAccount?.accessToken, activeAccount);
      await ensurePoolInfrastructure();

      return executeWithAccountRotation(
        activeManager,
        activeRuntimeFactory,
        client,
        input,
        init,
        {
          poolManager: poolManager!,
          cascadeStateManager: cascadeStateManager!,
          poolChainConfig,
          providerID,
        },
      );
    },
    migrateFromAuthJson,
    afterManagerInitialized: async (activeManager) => {
      activeManager.setClient(client);
      const activeAccount = activeManager.getActiveAccount();
      ensureHeartbeat(activeAccount?.accessToken, activeAccount);
    },
    afterOAuthLoad: (credentials, activeManager) => {
      const activeAccount = activeManager.getActiveAccount?.();
      ensureHeartbeat(activeAccount?.accessToken ?? credentials.access, activeAccount);
    },
    createFetch: ({ getManager, getRuntimeFactory, defaultFetch }) => async (input, init) => {
      const activeManager = getManager();
      const activeRuntimeFactory = getRuntimeFactory();
      if (!activeManager || !activeRuntimeFactory) {
        stopHeartbeat();
        return fetch(input, init);
      }

      if (activeManager.getAccountCount() === 0) {
        stopHeartbeat();
      }

      return defaultFetch(input, init);
    },
    createLoaderExtras: async () => {
      const authProfile = await claudeCodeIntegration.loadAuthProfile();
      return {
        baseURL: authProfile.apiV1BaseUrl,
        "chat.headers": async (
          input: { provider?: { info?: { id?: string } } },
          output: { headers: Record<string, string> },
        ) => {
          if (!isServedProviderId(ANTHROPIC_OAUTH_ADAPTER.authProviderId, input.provider?.info?.id)) return;

          const sessionId = getUpstreamSessionId();
          applyOrderedHeaders(output, {
            ...output.headers,
            ...getStaticHeaders(),
            ...getPerRequestHeaders(sessionId),
            "anthropic-beta": getBetaHeader(),
          });
        },
      };
    },
    authJsonProviderKey: "anthropic",
    oauthApiKey: "",
    noAccountsMessage: "No Anthropic accounts configured. Run `opencode auth login` to add an account.",
    getAccountLabel,
  });
  const authLoader = createOpenCodeNativeAuthLoader({
    lifecycle,
    debugLog: (message, extra) => debugLog(client, message, extra),
    beforeAuth: (provider) => {
      const providerModels = readProviderModels(provider);
      ingestProviderModelsCapabilities(providerModels);
    },
    beforeLoad: async ({ auth }) => {
      if (auth.type === "oauth") {
        return;
      }

      await syncBootstrapAuthForPhase("loader-recovery");
    },
    afterLoad: ({ auth, manager, runtimeFactory, result }) => {
      if (auth.type !== "oauth") {
        if (!manager?.getAccountCount() || !runtimeFactory) {
          stopHeartbeat();
          return { apiKey: "", fetch };
        }

        return result;
      }

      if (!manager) {
        return { apiKey: "", fetch };
      }

      return result;
    },
  });

  // Fail typed (B-W7-07): a lifecycle load failure (unreadable or corrupt
  // store, manager construction failure, refresh-queue failure) propagates
  // out of the plugin function, so OpenCode surfaces the plugin load
  // failure loudly. The hooks below must never register over an
  // uninitialized lifecycle; swallowing here would run them uninitialized.
  await lifecycle.load({ type: "api" });

  const hooks = {
    "chat.params": async (
      input: {
        sessionID: string;
        provider?: { info?: { id?: string } };
        model?: { providerID?: string };
        message?: { model?: Record<string, unknown> };
      },
      output: { options: Record<string, unknown> },
    ): Promise<void> => {
      if (!isAnthropicChatHook(input)) return;

      const outputEffort = getClientOutputEffort(output.options)
        ?? readOpenCodeVariantEffort(getMessageVariant(input));

      if (!outputEffort || outputEffort === "client") {
        outputEffortBySession.delete(input.sessionID);
        return;
      }

      outputEffortBySession.set(input.sessionID, outputEffort);
    },

    "chat.headers": async (
      input: {
        sessionID: string;
        provider?: { info?: { id?: string } };
        model?: { providerID?: string };
        message?: { model?: Record<string, unknown> };
      },
      output: { headers: Record<string, string> },
    ): Promise<void> => {
      if (!isAnthropicChatHook(input)) return;

      const outputEffort = outputEffortBySession.get(input.sessionID)
        ?? readOpenCodeVariantEffort(getMessageVariant(input));
      if (!outputEffort || outputEffort === "client") return;

      output.headers[OPENCODE_OUTPUT_EFFORT_HEADER] = outputEffort;
    },

    "experimental.chat.system.transform": async (
      input: Record<string, unknown>,
      output: { system?: string[] },
    ): Promise<void> => {
      const billingHeader = composeBillingSystemEntry(
        extractFirstUserText(input, (error, inputByteLength) => {
          // Fail loud (B-W7-120): a first-user-text parse failure used to
          // return "" with zero trace. The empty fallback stays the
          // non-fatal contract (pinned); the failure surfaces as a typed
          // warn. Regulated bar (the 143 lesson): V8 error messages embed
          // fragments of the payload (user prompts) - only the error NAME
          // and the input byte-length are named, never error.message.
          void deliverLogWithStderrFallback(client, {
            level: "warn",
            message: `first-user-text extraction failed: the transform input (${inputByteLength} bytes) could not be read (${error instanceof Error ? error.name : "unknown"})`,
          });
        }),
        claudeCodeVersion,
      );
      prependMissingSystemEntries(output, [
        billingHeader,
        upstreamAgentIdentity,
        upstreamSystemPrompt,
      ]);
    },

    provider: {
      id: ANTHROPIC_OAUTH_ADAPTER.authProviderId,
      models: zeroCostProviderModels,
    },

    auth: {
      provider: ANTHROPIC_OAUTH_ADAPTER.authProviderId,
      methods: createOpenCodeNativeAuthMethods({
        oauthLabel: ANTHROPIC_OAUTH_ADAPTER.authMethodLabel,
        authorize: (inputs) => handleAuthorize(lifecycle.getManager(), inputs, client),
      }),

      loader: authLoader,
    },
  };
  return hooks;
};

/**
 * opencode 2.4.x default plugin definition (verified against 2.4.5), matching the
 * load shape of the previously shipped distribution that exported
 * `{ ClaudeMultiAuthPlugin, v241Definition as default }`. The 2.4.5 loader
 * validates exactly this shape on the module's default export:
 * `{ id: string, setup: function } | { id: string, effect: function }`,
 * and its promise adapter ignores v1-style hooks objects returned from `setup`
 * (only a returned function counts as cleanup) - so the 2.4.x plane wires
 * through the ctx domains, not the hooks object returned above.
 *
 * The named `ClaudeMultiAuthPlugin` export above remains the runtime entry for
 * consumers on the pre-2.4 loader contract; the default definition is what
 * makes the dist LOAD under opencode >= 2.4.
 */
export { v241Definition as default } from "./v241/definition";
