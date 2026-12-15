import { createExecutorForProvider, errorMessage, getClearedOAuthBody, redactValue } from "opencode-multi-account-core";
import { ANTHROPIC_OAUTH_ADAPTER } from "../shared/constants";
import type {
  CascadeStateManager,
  ExecutorAccountManager,
  ExecutorRuntimeFactory,
  PluginClient,
  PoolChainConfig,
  PoolManager,
  RateLimitAccountManager,
} from "opencode-multi-account-core";
import { handleRateLimitResponse as handleRateLimitResponseForProvider } from "../accounts/rate-limit";
import { executeWithPoolChainRotation } from "./pool-chain";
import type { PoolChainAccountManager } from "./pool-chain";
import { formatWaitTime, getAccountLabel, showToast, sleep } from "../shared/utils";

const { executeWithAccountRotation: executeWithCoreAccountRotation } = createExecutorForProvider("Anthropic", {
  handleRateLimitResponse: async (manager, client, account, response) =>
    handleRateLimitResponseForProvider(
      manager as RateLimitAccountManager,
      client,
      account,
      response,
    ),
  formatWaitTime,
  sleep,
  showToast,
  getAccountLabel,
});

interface PoolChainExecutorOptions {
  poolManager: PoolManager;
  cascadeStateManager: CascadeStateManager;
  poolChainConfig: PoolChainConfig;
  /** The provider instance id the request rides; a matching pool name binds the selection to that pool (AzDO #3125). */
  providerID?: string;
}

function isAllAccountsTerminalError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return errorMessage(error).includes("All Anthropic accounts");
}

async function clearAuthIfNoUsableAccount(
  manager: ExecutorAccountManager,
  client: PluginClient,
): Promise<void> {
  await manager.refresh();
  if (manager.hasAnyUsableAccount()) return;

  await client.auth
    .set({
      path: { id: ANTHROPIC_OAUTH_ADAPTER.authProviderId },
      body: getClearedOAuthBody(),
    })
    .catch((error) => {
      // Fail loud (B-W7-51): when every account is exhausted the stale
      // OpenCode auth must be cleared; a failed clear is never a silent
      // no-op - the stale credentials would survive with no signal
      // anywhere. The rotation error still propagates to the caller.
      client.app.log(redactValue({
        body: {
          service: ANTHROPIC_OAUTH_ADAPTER.serviceLogName,
          level: "error",
          message: "stale OpenCode auth could not be cleared after all Anthropic accounts were exhausted",
          extra: {
            error: errorMessage(error),
          },
        },
      })).catch(() => {});
    });
}

function hasPoolChainEntries(config: PoolChainConfig): boolean {
  return (config.pools?.length ?? 0) > 0 || (config.chains?.length ?? 0) > 0;
}

export async function executeWithAccountRotation(
  manager: ExecutorAccountManager,
  runtimeFactory: ExecutorRuntimeFactory,
  client: PluginClient,
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: PoolChainExecutorOptions,
): Promise<Response> {
  try {
    if (!options || !hasPoolChainEntries(options.poolChainConfig)) {
      return await executeWithCoreAccountRotation(manager, runtimeFactory, client, input, init);
    }

    return await executeWithPoolChainRotation(
      manager as unknown as PoolChainAccountManager,
      runtimeFactory,
      options.poolManager,
      options.cascadeStateManager,
      options.poolChainConfig,
      client,
      input,
      init,
      options.providerID,
    );
  } catch (error) {
    if (isAllAccountsTerminalError(error)) {
      await clearAuthIfNoUsableAccount(manager, client);
    }
    throw error;
  }
}
