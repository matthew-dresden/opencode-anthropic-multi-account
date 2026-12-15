import { createExecutorForProvider } from "opencode-multi-account-core";
import type {
  CascadeStateManager,
  ExecutorAccountManager,
  ExecutorRuntimeFactory,
  PoolChainConfig,
  PoolConfig,
  PoolManager,
} from "opencode-multi-account-core";
import { handleRateLimitResponse as handleRateLimitResponseForProvider } from "../accounts/rate-limit";
import { poolInstanceBindingFor, resolvePoolForProvider, type PoolInstanceBinding } from "./pool-binding";
import { formatWaitTime, getAccountLabel, showToast, sleep } from "../shared/utils";
import type { ManagedAccount, PluginClient } from "../shared/types";
interface PoolChainQueueEntry {
  accountUuid: string;
  chainIndex?: number;
}

type RateLimitManager = Parameters<typeof handleRateLimitResponseForProvider>[0];

export interface PoolChainAccountManager extends ExecutorAccountManager, RateLimitManager {
  getAccounts(): ManagedAccount[];
  isRateLimited(account: ManagedAccount): boolean;
  getActiveAccount(): ManagedAccount | null;
}

function buildCascadePrompt(input: RequestInfo | URL, init?: RequestInit): string {
  if (typeof init?.body === "string" && init.body.length > 0) {
    return init.body;
  }

  const method = init?.method ?? "GET";
  return `${method}:${String(input)}`;
}

function createQueueAwareManager(
  manager: PoolChainAccountManager,
  queue: PoolChainQueueEntry[],
  cascadeStateManager: CascadeStateManager,
  boundPool: { binding: PoolInstanceBinding; pool: PoolConfig; providerID: string } | null,
): PoolChainAccountManager {
  return Object.create(manager, {
    selectAccount: { value: async function selectAccount(stickyKey?: string) {
      await manager.refresh();

      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) break;

        const account = manager
          .getAccounts()
          .find((candidate) => candidate.uuid === next.accountUuid);

        if (!account?.uuid) continue;
        if (!account.enabled || account.isAuthDisabled) continue;
        if (manager.isRateLimited(account)) continue;

        cascadeStateManager.markAttempted(account.uuid);
        if (next.chainIndex !== undefined) {
          cascadeStateManager.markVisitedChainIndex(next.chainIndex);
        }
        return account;
      }

      // The per-instance pool binding (AzDO #3125): when the request's provider
      // id names a pool, the drained-queue fallback selection draws from that
      // pool's members only - round-robin, sticky per session - and never from
      // the store's global active account, which is the default pool's state.
      // An exhausted bound pool fails typed, naming the pool: the store-wide
      // "All Anthropic accounts" message would misdiagnose a lane whose other
      // accounts are healthy, and its wording would wrongly trigger the
      // stale-auth clear path.
      if (boundPool) {
        const uuid = await boundPool.binding.select(manager, boundPool.pool, stickyKey);
        if (!uuid) {
          throw new Error(
            `the pool "${boundPool.pool.name}" serving the ${boundPool.providerID} instance has no available member `
              + "(every member is rate-limited, exhausted, or disabled); "
              + "add accounts to the pool or wait for the rate-limit window",
          );
        }
        return manager.getAccounts().find((candidate) => candidate.uuid === uuid) ?? null;
      }

      return manager.selectAccount(stickyKey);
    }},
  });
}

/**
 * The failover-plan manager for a bound request: its selectAccount is the
 * binding's in-pool selection, so the plan builder's preferred-member probe can
 * never reach outside the bound pool NOR move the store's global active account
 * (the real selectAccount persists it - the default pool's serving state).
 * getAccounts and isRateLimited pass through unchanged.
 */
function createBoundPlanManager(
  manager: PoolChainAccountManager,
  binding: PoolInstanceBinding,
  pool: PoolConfig,
): {
  getAccounts: PoolChainAccountManager["getAccounts"];
  isRateLimited: PoolChainAccountManager["isRateLimited"];
  selectAccount: () => Promise<ManagedAccount | null>;
} {
  return {
    getAccounts: () => manager.getAccounts(),
    isRateLimited: (account) => manager.isRateLimited(account),
    selectAccount: async () => {
      const uuid = await binding.select(manager, pool);
      if (!uuid) return null;
      return manager.getAccounts().find((candidate) => candidate.uuid === uuid) ?? null;
    },
  };
}

export async function executeWithPoolChainRotation(
  manager: PoolChainAccountManager,
  runtimeFactory: ExecutorRuntimeFactory,
  poolManager: PoolManager,
  cascadeStateManager: CascadeStateManager,
  poolChainConfig: PoolChainConfig,
  client: PluginClient,
  input: RequestInfo | URL,
  init?: RequestInit,
  providerID?: string,
): Promise<Response> {
  const cascadePrompt = buildCascadePrompt(input, init);
  const currentAccountUuid = manager.getActiveAccount()?.uuid;
  cascadeStateManager.startTurn(cascadePrompt, currentAccountUuid);

  // The per-instance pool binding (AzDO #3125): a provider id that names an
  // enabled pool binds this request's selection to that pool's members. The
  // binding is per PoolManager (process-lifetime), so the round-robin cursor
  // and the per-session sticky bindings survive across requests.
  const boundPoolConfig = providerID !== undefined
    ? resolvePoolForProvider(poolChainConfig, providerID)
    : null;
  const boundPool = boundPoolConfig
    ? { binding: poolInstanceBindingFor(poolManager), pool: boundPoolConfig, providerID: providerID! }
    : null;

  const queue: PoolChainQueueEntry[] = [];
  const queuedAccountUuids = new Set<string>();
  const queueAwareManager = createQueueAwareManager(manager, queue, cascadeStateManager, boundPool);

  const { executeWithAccountRotation } = createExecutorForProvider("Anthropic", {
    handleRateLimitResponse: async (rawManager, rawClient, account, response) => {
      await handleRateLimitResponseForProvider(
        rawManager as Parameters<typeof handleRateLimitResponseForProvider>[0],
        rawClient,
        account,
        response,
      );

      if (!account.uuid) return;

      poolManager.markExhausted(account.uuid);
      cascadeStateManager.markAttempted(account.uuid);

      const cascadeState = cascadeStateManager.ensureCascadeState(cascadePrompt, account.uuid);
      // The failover plan for a bound request probes members through the
      // binding-scoped manager (in-pool selection, never the real
      // selectAccount), and its candidates are filtered to the bound pool so a
      // declared chain cannot serve the instance from a foreign pool.
      const planAccountManager = boundPool
        ? createBoundPlanManager(manager, boundPool.binding, boundPool.pool)
        : manager;
      const failoverPlan = await poolManager.buildFailoverPlan(
        account,
        poolChainConfig,
        planAccountManager,
        {
          attemptedAccounts: cascadeState.attemptedAccounts,
          visitedChainIndexes: cascadeState.visitedChainIndexes,
        },
      );
      const candidates = boundPool
        ? failoverPlan.candidates.filter((candidate) => boundPool.pool.members.includes(candidate.accountUuid))
        : failoverPlan.candidates;

      for (const candidate of candidates) {
        if (queuedAccountUuids.has(candidate.accountUuid)) continue;
        queue.push({
          accountUuid: candidate.accountUuid,
          chainIndex: candidate.chainIndex,
        });
        queuedAccountUuids.add(candidate.accountUuid);
      }
    },
    formatWaitTime,
    sleep,
    showToast,
    getAccountLabel,
  });

  try {
    return await executeWithAccountRotation(
      queueAwareManager,
      runtimeFactory,
      client,
      input,
      init,
    );
  } finally {
    cascadeStateManager.clearCascadeState();
  }
}
