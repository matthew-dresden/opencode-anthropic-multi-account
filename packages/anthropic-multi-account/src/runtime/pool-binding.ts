import type { PoolChainConfig, PoolConfig, PoolManager } from "opencode-multi-account-core";

// The per-instance pool binding (AzDO #3125, the plugin half of the estate's
// anthropic pool mode): the estate renders ONE pool per declaring anthropic
// instance into multiauth-pools.json, the pool NAME being the instance's
// effective provider id (docs/properties.md "The anthropic pool mode"). This
// module is the shared seam both plugin planes use to serve any anthropic-*
// provider id and bind it to its pool by name: the pool named by the instance's
// effective id is the pool that serves that instance, round-robin across
// sessions, sticky per session.
//
// Decisions this header records:
// - Served ids: the base id exactly ("anthropic") plus instance ids on the
//   `anthropic-` dash prefix. Anything else (look-alikes that merely CONTAIN
//   the base id, the prefix without the separator, foreign providers) is not
//   the plugin's lane and never serves.
// - Pool resolution is exact-name against the plugin's pool document, enabled
//   pools only. A named-but-disabled pool is not bound: the instance falls to
//   the default pool serving (the estate's default-pool stance - a pool block
//   the plugin disabled expresses "this dedicated pool is off", not "this
//   instance is off").
// - The binding NEVER consults the account manager's selectAccount: that moves
//   the store's global active account, which is the default pool's serving
//   state. A bound instance must not steer the default lane and the default
//   lane must not steer a bound instance. Available members come from
//   PoolManager.getAvailableMembers (store membership, enabled/auth state,
//   exhaustion, rate limits), so a pool member with no backing account never
//   serves and the binding never reaches outside its pool.
// - The per-session sticky map is bounded (FIFO eviction) - session ids are
//   host-controlled input and the map must not grow with them.

/**
 * The member-visibility view the binding reads through (never selectAccount):
 * structurally pinned to core's exported PoolMemberView, so the binding cannot
 * call the account manager's selectAccount - the call that would move the
 * store's global active account, the default pool's serving state.
 */
export type PoolBoundAccountManager = import("opencode-multi-account-core").PoolMemberView;

/** True when the provider id is this plugin's lane: the base id or a `base-` prefixed instance id. */
export function isServedProviderId(baseId: string, providerId: string | undefined): boolean {
  if (typeof providerId !== "string" || providerId.length === 0) return false;
  return providerId === baseId || providerId.startsWith(`${baseId}-`);
}

/**
 * The enabled pool named exactly by the provider id, or null when the id has no
 * binding (the base id, an instance with no pool block, a disabled pool).
 */
export function resolvePoolForProvider(config: PoolChainConfig, providerId: string): PoolConfig | null {
  return config.pools?.find((pool) => pool.name === providerId && pool.enabled) ?? null;
}

export interface PoolInstanceBindingOptions {
  /** Maximum per-pool/per-session sticky bindings held at once (FIFO eviction). */
  stickyCapacity?: number;
}

export interface PoolInstanceBinding {
  /**
   * The pool member serving this selection: sticky per session when a stickyKey
   * is given, otherwise the pool's round-robin cursor advance. Null when the
   * pool has no available member.
   */
  select(
    manager: PoolBoundAccountManager,
    pool: PoolConfig,
    stickyKey?: string,
  ): Promise<string | null>;
  /** The member this pool's round-robin last served (cleared by exhaust). */
  lastServed(poolName: string): string | undefined;
  /** The member this session last drew from the pool (cleared by exhaust). */
  servedUuidFor(poolName: string, stickyKey: string): string | undefined;
  /** Marks the member exhausted in the pool plane and clears every binding to it. */
  exhaust(uuid: string): void;
}

const DEFAULT_STICKY_CAPACITY = 1024;

// One binding per PoolManager, for the manager's lifetime: the round-robin
// cursor and the sticky bindings are per-pool process state, so a new binding
// per request would reset them. The executor planes create the binding through
// this accessor rather than owning one.
const bindingsByPoolManager = new WeakMap<PoolManager, PoolInstanceBinding>();

export function poolInstanceBindingFor(
  poolManager: PoolManager,
  options: PoolInstanceBindingOptions = {},
): PoolInstanceBinding {
  const existing = bindingsByPoolManager.get(poolManager);
  if (existing) return existing;
  const created = createPoolInstanceBinding(poolManager, options);
  bindingsByPoolManager.set(poolManager, created);
  return created;
}

export function createPoolInstanceBinding(
  poolManager: PoolManager,
  options: PoolInstanceBindingOptions = {},
): PoolInstanceBinding {
  const stickyCapacity = options.stickyCapacity ?? DEFAULT_STICKY_CAPACITY;
  const stickyByKey = new Map<string, string>();
  const lastServedByPool = new Map<string, string>();

  const bindKey = (poolName: string, stickyKey: string): string => `${poolName}\u0000${stickyKey}`;

  const putSticky = (key: string, uuid: string): void => {
    // Drop the key first (a refresh of an existing binding must not evict an
    // unrelated entry), then evict the oldest entries while at capacity.
    stickyByKey.delete(key);
    while (stickyByKey.size >= stickyCapacity) {
      const oldest = stickyByKey.keys().next().value;
      if (oldest === undefined) break;
      stickyByKey.delete(oldest);
    }
    stickyByKey.set(key, uuid);
  };

  return {
    async select(manager, pool, stickyKey?) {
      const available = poolManager.getAvailableMembers(pool, manager);
      if (available.length === 0) return null;

      if (stickyKey !== undefined && stickyKey !== "") {
        const bound = stickyByKey.get(bindKey(pool.name, stickyKey));
        if (bound !== undefined && available.includes(bound)) return bound;
      }

      const last = lastServedByPool.get(pool.name);
      const cursorIndex = last !== undefined ? available.indexOf(last) : -1;
      const next = cursorIndex >= 0
        ? available[(cursorIndex + 1) % available.length]!
        : available[0]!;

      lastServedByPool.set(pool.name, next);
      if (stickyKey !== undefined && stickyKey !== "") {
        putSticky(bindKey(pool.name, stickyKey), next);
      }
      return next;
    },

    lastServed(poolName) {
      return lastServedByPool.get(poolName);
    },

    servedUuidFor(poolName, stickyKey) {
      return stickyByKey.get(bindKey(poolName, stickyKey));
    },

    exhaust(uuid) {
      poolManager.markExhausted(uuid);
      for (const [key, bound] of stickyByKey) {
        if (bound === uuid) stickyByKey.delete(key);
      }
      for (const [poolName, last] of lastServedByPool) {
        if (last === uuid) lastServedByPool.delete(poolName);
      }
    },
  };
}
