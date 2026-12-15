import { describe, expect, test } from "vitest";
import { PoolManager, type PoolChainConfig, type PoolConfig } from "opencode-multi-account-core";
import {
  createPoolInstanceBinding,
  isServedProviderId,
  resolvePoolForProvider,
  type PoolBoundAccountManager,
} from "../../src/runtime/pool-binding";
import type { ManagedAccount } from "../../src/shared/types";

// The per-instance pool binding (AzDO #3125): the estate's pool mode renders one
// pool per declaring anthropic instance, the pool NAME being the instance's
// effective provider id (docs/properties.md "The anthropic pool mode"). The
// plugin side serves any anthropic-* provider id and binds each to its pool by
// name: the pool named by the instance's effective id is the pool that serves
// that instance - round-robin across sessions, sticky per session.
//
// The binding NEVER consults the manager's selectAccount: that moves the store's
// global active account, which is the default pool's own serving state. A
// pool-served instance must not steer the default lane, and the default lane
// must not steer a bound instance. Pool membership comes from
// PoolManager.getAvailableMembers (accounts + rate-limit state only).

function createAccount(uuid: string, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    index: 0,
    uuid,
    email: `${uuid}@example.com`,
    refreshToken: `rt-${uuid}`,
    accessToken: `at-${uuid}`,
    addedAt: Date.now(),
    lastUsed: Date.now(),
    enabled: true,
    consecutiveAuthFailures: 0,
    isAuthDisabled: false,
    ...overrides,
  };
}

interface BindingManagerOptions {
  rateLimited?: Set<string>;
}

function createBindingManager(
  accounts: ManagedAccount[],
  options: BindingManagerOptions = {},
): PoolBoundAccountManager {
  const rateLimited = options.rateLimited ?? new Set<string>();
  return {
    getAccounts: () => accounts,
    isRateLimited: (account: ManagedAccount) => rateLimited.has(account.uuid!),
    // The binding must never steer the default lane: selectAccount staying
    // unimplemented (a call would throw via the missing member at runtime only
    // if the binding regressed) keeps that contract honest in tests.
  } as PoolBoundAccountManager;
}

function pool(name: string, members: string[], enabled = true): PoolConfig {
  return { name, baseProvider: "anthropic", members, enabled };
}

function config(...pools: PoolConfig[]): PoolChainConfig {
  return { pools, chains: [] };
}

describe("isServedProviderId", () => {
  test("serves the base id exactly", () => {
    expect(isServedProviderId("anthropic", "anthropic")).toBe(true);
  });

  test("serves instance ids on the base-id dash prefix", () => {
    expect(isServedProviderId("anthropic", "anthropic-pool-a")).toBe(true);
    expect(isServedProviderId("anthropic", "anthropic-sonnet-work")).toBe(true);
  });

  test.each([
    ["a foreign provider", "openai"],
    ["a look-alike that merely contains the base id", "not-anthropic"],
    ["the base id without the dash separator", "anthropicpool-a"],
    ["an undefined id", undefined],
  ])("refuses %s", (_label, providerId) => {
    expect(isServedProviderId("anthropic", providerId as string | undefined)).toBe(false);
  });
});

describe("resolvePoolForProvider", () => {
  test("resolves the pool named exactly by the provider id", () => {
    const pools = config(
      pool("anthropic-pool-a", ["uuid-a1"]),
      pool("anthropic-pool-b", ["uuid-b1"]),
    );
    expect(resolvePoolForProvider(pools, "anthropic-pool-b")?.members).toEqual(["uuid-b1"]);
  });

  test("refuses ids with no named pool", () => {
    expect(resolvePoolForProvider(config(pool("anthropic-pool-a", ["uuid-a1"])), "anthropic")).toBeNull();
    expect(resolvePoolForProvider(config(), "anthropic-pool-a")).toBeNull();
  });

  test("a disabled named pool is not bound (the instance falls to the default pool serving)", () => {
    const pools = config(pool("anthropic-pool-a", ["uuid-a1"], false));
    expect(resolvePoolForProvider(pools, "anthropic-pool-a")).toBeNull();
  });
});

describe("createPoolInstanceBinding", () => {
  test("round-robins across the pool's available members between sessions", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    const accounts = [createAccount("uuid-a1"), createAccount("uuid-a2")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1", "uuid-a2"]);

    const first = await binding.select(manager, target, "session-1");
    const second = await binding.select(manager, target, "session-2");

    expect(first).toBe("uuid-a1");
    expect(second).toBe("uuid-a2");
  });

  test("a session sticks to its served member across selections", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    const accounts = [createAccount("uuid-a1"), createAccount("uuid-a2")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1", "uuid-a2"]);

    const served = await binding.select(manager, target, "session-1");
    expect(await binding.select(manager, target, "session-1")).toBe(served);
    expect(await binding.select(manager, target, "session-1")).toBe(served);
  });

  test("a sticky binding moves the session when its member stops being available", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    const accounts = [createAccount("uuid-a1"), createAccount("uuid-a2")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1", "uuid-a2"]);

    const served = await binding.select(manager, target, "session-1");
    // The served member exhausts: the same session must move to the other member.
    binding.exhaust(served!);

    const next = await binding.select(manager, target, "session-1");
    expect(next).toBe("uuid-a2");
  });

  test("rate-limited and auth-disabled members never serve", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    const accounts = [
      createAccount("uuid-a1", { isAuthDisabled: true }),
      createAccount("uuid-a2"),
    ];
    const manager = createBindingManager(accounts, { rateLimited: new Set(["uuid-a2"]) });
    const target = pool("anthropic-pool-a", ["uuid-a1", "uuid-a2"]);

    expect(await binding.select(manager, target, "session-1")).toBeNull();
  });

  test("an exhausted single-member pool serves nothing until the exhaustion lapses", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    const accounts = [createAccount("uuid-a1")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1"]);

    const served = await binding.select(manager, target, "session-1");
    expect(served).toBe("uuid-a1");
    binding.exhaust("uuid-a1");
    expect(await binding.select(manager, target, "session-1")).toBeNull();
  });

  test("foreign-pool members never serve a bound instance (members are the binding, not the store)", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    // The store holds pool-b accounts ONLY; the pool declares uuid-a1 which is
    // absent from the store. A pool member with no backing account is not
    // available; the binding must serve nothing rather than reach outside.
    const accounts = [createAccount("uuid-b1"), createAccount("uuid-b2")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1"]);

    expect(await binding.select(manager, target, "session-1")).toBeNull();
  });

  test("the sticky map stays bounded (FIFO eviction, no unbounded growth)", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager, { stickyCapacity: 4 });
    const accounts = [createAccount("uuid-a1"), createAccount("uuid-a2")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1", "uuid-a2"]);

    const oldest = await binding.select(manager, target, "session-0");
    for (let i = 1; i <= 8; i++) {
      await binding.select(manager, target, `session-${i}`);
    }

    // The eviction is discriminating: the flooded-out oldest binding is GONE
    // (not merely stale) and a recent binding survives. With eviction removed,
    // session-0's entry would still resolve and the first assertion would fail.
    expect(binding.servedUuidFor("anthropic-pool-a", "session-0")).toBeUndefined();
    expect(binding.servedUuidFor("anthropic-pool-a", "session-8")).toBeDefined();

    // The evicted session re-selects round-robin instead of holding a stale binding.
    const rebound = await binding.select(manager, target, "session-0");
    expect(rebound).not.toBeNull();
    expect(target.members).toContain(rebound);
    expect(typeof oldest).toBe("string");
  });

  test("a sticky binding refresh at capacity does not evict an unrelated session", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager, { stickyCapacity: 2 });
    const accounts = [createAccount("uuid-a1"), createAccount("uuid-a2")];
    const rateLimited = new Set<string>();
    const manager = createBindingManager(accounts, { rateLimited });
    const target = pool("anthropic-pool-a", ["uuid-a1", "uuid-a2"]);

    await binding.select(manager, target, "session-1");
    await binding.select(manager, target, "session-2");
    // The map is at capacity. session-2's member is rate-limited (NOT
    // exhausted - the sticky entry survives), so session-2's refresh rebinds
    // over an EXISTING key at capacity: the delete-first ordering must evict
    // nothing. Evicting first would drop session-1's unrelated binding.
    rateLimited.add("uuid-a2");

    const rebound = await binding.select(manager, target, "session-2");
    expect(rebound).toBe("uuid-a1");
    expect(binding.servedUuidFor("anthropic-pool-a", "session-1")).toBe("uuid-a1");
    expect(binding.servedUuidFor("anthropic-pool-a", "session-2")).toBe("uuid-a1");
  });

  test("lastServed tracks the pool's round-robin cursor and exhaust clears it", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    const accounts = [createAccount("uuid-a1"), createAccount("uuid-a2")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1", "uuid-a2"]);

    const served = await binding.select(manager, target, "session-1");
    expect(binding.lastServed("anthropic-pool-a")).toBe(served);

    binding.exhaust(served!);
    expect(binding.lastServed("anthropic-pool-a")).toBeUndefined();
  });

  test("servedUuidFor reports the session's served member and exhaust clears it", async () => {
    const poolManager = new PoolManager();
    const binding = createPoolInstanceBinding(poolManager);
    const accounts = [createAccount("uuid-a1")];
    const manager = createBindingManager(accounts);
    const target = pool("anthropic-pool-a", ["uuid-a1"]);

    await binding.select(manager, target, "session-1");
    expect(binding.servedUuidFor("anthropic-pool-a", "session-1")).toBe("uuid-a1");

    binding.exhaust("uuid-a1");
    expect(binding.servedUuidFor("anthropic-pool-a", "session-1")).toBeUndefined();
  });
});
