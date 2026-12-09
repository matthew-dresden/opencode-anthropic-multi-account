import { randomInt } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTestDir } from "./helpers";
import { fabricateKey, randomChars } from "./support/key-fixtures";

// The registry is process-global module state, so a test loads a FRESH
// module graph: no test depends on what another registered or on test order.
async function freshRedact() {
  vi.resetModules();
  return import("../src/redact");
}

// A distinct, separator-free, deterministic-length secret (cheap to build in bulk).
function filler(index: number, length: number): string {
  const head = `k${index.toString(36).padStart(7, "0")}`;
  return head + "x".repeat(length - head.length);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the registry is bound to the credential lifecycle", () => {
  test("500 rotations spread over 20 accounts, refresh token only, keep the registry at the live credentials, and no rotated-out secret is retained", async () => {
    const redact = await freshRedact();
    const ACCOUNTS = 20;
    const ROTATIONS = 500;
    const live = Array.from({ length: ACCOUNTS }, () => ({ access: fabricateKey(48), refresh: fabricateKey(48) }));
    const rotatedOut: string[] = [];
    live.forEach((creds, i) => redact.reconcileSecrets(`account:${i}`, [creds.access, creds.refresh]));

    for (let round = 0; round < ROTATIONS; round += 1) {
      const i = randomInt(ACCOUNTS);
      const creds = live[i]!;
      rotatedOut.push(creds.refresh);
      creds.refresh = fabricateKey(48);
      redact.reconcileSecrets(`account:${i}`, [creds.access, creds.refresh]);
      if (round % 50 === 0) {
        expect(redact.registryStats().entries).toBeLessThanOrEqual(ACCOUNTS * 2);
      }
    }

    expect(redact.registryStats().entries).toBe(ACCOUNTS * 2);
    expect(redact.registryStats().saturated).toBe(false);
    for (const old of rotatedOut) expect(redact.scrub(`x ${old} y`), "a rotated-out secret must not be retained").toBe(`x ${old} y`);
    for (const creds of live) {
      expect(redact.scrub(creds.access)).toBe(redact.REDACTED);
      expect(redact.scrub(creds.refresh)).toBe(redact.REDACTED);
    }
  });

  test("account removal releases its secrets; two owners of one value do not unregister the other's secret", async () => {
    const redact = await freshRedact();
    const shared = fabricateKey(48);
    const own = fabricateKey(48);
    redact.reconcileSecrets("account:a", [shared, own]);
    redact.reconcileSecrets("account:b", [shared]);
    redact.releaseSecrets("account:a");
    expect(redact.scrub(shared), "still held by account:b").toBe(redact.REDACTED);
    expect(redact.scrub(own), "removed with account:a").toBe(own);
    redact.releaseSecrets("account:b");
    expect(redact.scrub(shared)).toBe(shared);
    expect(redact.registryStats().entries).toBe(0);
    expect(redact.registryStats().chars).toBe(0);
  });

  test("releaseSecretsExcept drops the owners of removed rows and keeps the live ones", async () => {
    const redact = await freshRedact();
    const a = fabricateKey(48);
    const b = fabricateKey(48);
    redact.reconcileSecrets("table:1", [a]);
    redact.reconcileSecrets("table:2", [b]);
    redact.reconcileSecrets("other:1", [fabricateKey(48)]);
    redact.releaseSecretsExcept("table:", new Set(["table:1"]));
    expect(redact.scrub(a)).toBe(redact.REDACTED);
    expect(redact.scrub(b)).toBe(b);
    expect(redact.registryStats().entries).toBe(2);
  });

  test("in-flight Authorization secrets are limited per source to IN_FLIGHT_SECRETS_PER_SOURCE and do not unregister a pool-held secret", async () => {
    const redact = await freshRedact();
    const pooled = fabricateKey(48);
    redact.reconcileSecrets("pool", [pooled]);
    redact.bearerAuthorization(pooled, "source one");
    const used: string[] = [];
    for (let i = 0; i < redact.IN_FLIGHT_SECRETS_PER_SOURCE * 5; i += 1) {
      used.push(fabricateKey(48));
      redact.bearerAuthorization(used[i]!, "source one");
    }
    expect(redact.registryStats().entries).toBeLessThanOrEqual(1 + redact.IN_FLIGHT_SECRETS_PER_SOURCE);
    expect(redact.scrub(pooled), "the pool still holds it after the in-flight window moved on").toBe(redact.REDACTED);
    expect(redact.scrub(used[used.length - 1]!)).toBe(redact.REDACTED);
    expect(redact.scrub(used[0]!)).toBe(used[0]);
  });

  test("property: across the randomised hold / rotate / release sequences generated, a live secret does not appear in the errors and logs checked", async () => {
    const redact = await freshRedact();
    const OWNERS = ["pool:file", "pool:table:1", "pool:table:2", "pool:table:3"];
    const held = new Map<string, Set<string>>(OWNERS.map((owner) => [owner, new Set<string>()]));
    const pool = Array.from({ length: 12 }, () => fabricateKey(40 + randomInt(30)));

    for (let step = 0; step < 400; step += 1) {
      const owner = OWNERS[randomInt(OWNERS.length)]!;
      const op = randomInt(4);
      if (op === 0) {
        held.set(owner, new Set());
        redact.releaseSecrets(owner);
      } else {
        const next = new Set<string>();
        const count = 1 + randomInt(3);
        for (let k = 0; k < count; k += 1) next.add(op === 1 ? pool[randomInt(pool.length)]! : fabricateKey(40));
        held.set(owner, next);
        redact.reconcileSecrets(owner, next);
      }

      const liveNow = new Set([...held.values()].flatMap((set) => [...set]));
      for (const secret of liveNow) {
        const error = new Error(`outer ${secret}`, { cause: new Error(`inner ${secret}`, { cause: `${secret}` }) });
        const surfaces = [
          redact.scrub(`log ${secret}`),
          redact.errorMessage(error),
          JSON.stringify(redact.redactValue({ body: { level: "error", message: `m ${secret}`, extra: { error, secret } } })),
        ].join("\n");
        expect(surfaces.includes(secret), `a live secret reached an output at step ${step}`).toBe(false);
      }
      expect(redact.registryStats().entries).toBeLessThanOrEqual(liveNow.size + 0);
    }
  });
});

describe("registering is not refused at capacity; the registry degrades to conservative logging", () => {
  async function saturate(redact: Awaited<ReturnType<typeof freshRedact>>) {
    for (let i = 0; i < redact.MAX_REGISTRY_ENTRIES; i += 1) redact.reconcileSecrets(`fill:${i}`, [filler(i, 24)]);
    expect(redact.registryStats().saturated).toBe(false);
    const pendingSecret = fabricateKey(48);
    redact.reconcileSecrets("late-account", [pendingSecret]);
    expect(redact.registryStats().saturated).toBe(true);
    return pendingSecret;
  }

  test("a load check and Authorization building keep working, logs go conservative and key-free, and one key-free event is emitted", async () => {
    const redact = await freshRedact();
    const events: unknown[] = [];
    redact.subscribeRegistryEvents((event) => events.push(event));
    const pendingSecret = await saturate(redact);

    // The credential path is not blocked.
    const header = redact.bearerAuthorization(fabricateKey(48), "saturated source");
    expect(header.startsWith("Bearer ")).toBe(true);
    expect(() => redact.assertPoolKeyMaterial("pool file", [{ index: 0, field: "accessToken", value: fabricateKey(48) }])).not.toThrow();
    // Malformed-key refusal is unchanged.
    expect(() => redact.assertPoolKeyMaterial("pool file", [{ index: 0, field: "accessToken", value: `${randomChars(12)}\n${randomChars(12)}` }])).toThrow(redact.KeyMaterialError);
    expect(() => redact.bearerAuthorization(`${randomChars(12)} ${randomChars(12)}`, "saturated source")).toThrow(redact.KeyMaterialError);

    // Conservative logging: the values of non-allowlisted fields are redacted.
    const error = new Error(`boom ${pendingSecret}`, { cause: new Error(`cause ${pendingSecret}`) });
    const logged = JSON.stringify(redact.redactValue({
      body: { service: "svc", level: "error", message: `failed ${pendingSecret}`, extra: { error, text: redact.errorMessage(error) } },
      sessionKey: `fallback:${pendingSecret}`,
      status: 500,
    }));
    expect(logged).not.toContain(pendingSecret);
    expect(logged).toContain('"level":"error"');
    expect(logged).toContain('"service":"svc"');
    expect(logged).toContain('"status":500');
    expect(logged).toContain(redact.REDACTED);
    expect(logged).not.toContain("failed");
    expect(redact.conservativeLoggingSafeFields).toEqual(expect.arrayContaining(["level", "status", "service"]));

    // One typed, key-free event for the episode.
    redact.reconcileSecrets("late-account-2", [fabricateKey(48)]);
    redact.reconcileSecrets("late-account-3", [fabricateKey(48)]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "registry-saturated", maxEntries: redact.MAX_REGISTRY_ENTRIES, maxChars: redact.MAX_REGISTRY_CHARS });
    expect(JSON.stringify(events)).not.toContain(pendingSecret);
  });

  test("freeing capacity ends conservative mode, registers the pending secrets, and a new saturation is a new episode", async () => {
    const redact = await freshRedact();
    const events: unknown[] = [];
    redact.subscribeRegistryEvents((event) => events.push(event));
    const pendingSecret = await saturate(redact);
    expect(redact.scrub(pendingSecret)).toBe(pendingSecret);

    redact.releaseSecrets("fill:0");
    expect(redact.registryStats().saturated).toBe(false);
    expect(redact.scrub(`x ${pendingSecret}`), "the pending secret is registered once capacity is free").toBe(`x ${redact.REDACTED}`);
    const normal = JSON.stringify(redact.redactValue({ body: { level: "info", message: "plain text", extra: { n: 1 } } }));
    expect(normal).toContain("plain text");

    redact.reconcileSecrets("late-again", [fabricateKey(48)]);
    expect(redact.registryStats().saturated).toBe(true);
    expect(events).toHaveLength(2);
  });

  test("with no subscriber the event goes to stderr once, key-free", async () => {
    const redact = await freshRedact();
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const pendingSecret = await saturate(redact);
    redact.reconcileSecrets("late-2", [fabricateKey(48)]);
    const lines = writes.filter((line) => line.includes("registry-saturated"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(pendingSecret);
  });
});

describe("exact capacity boundaries (fresh registry per test)", () => {
  test("entry bound: MAX_REGISTRY_ENTRIES entries are accepted, one more saturates", async () => {
    const redact = await freshRedact();
    for (let i = 0; i < redact.MAX_REGISTRY_ENTRIES; i += 1) redact.reconcileSecrets(`o:${i}`, [filler(i, 16)]);
    expect(redact.registryStats()).toMatchObject({ entries: redact.MAX_REGISTRY_ENTRIES, saturated: false });
    redact.reconcileSecrets("o:over", [filler(redact.MAX_REGISTRY_ENTRIES, 16)]);
    expect(redact.registryStats()).toMatchObject({ entries: redact.MAX_REGISTRY_ENTRIES, saturated: true });
  });

  test("character bound: MAX_REGISTRY_CHARS characters are accepted, a further 8-character value saturates", async () => {
    const redact = await freshRedact();
    const BIG = 16_384;
    const fits = redact.MAX_REGISTRY_CHARS / BIG;
    for (let i = 0; i < fits; i += 1) redact.reconcileSecrets(`big:${i}`, [filler(i, BIG)]);
    expect(redact.registryStats()).toMatchObject({ chars: redact.MAX_REGISTRY_CHARS, saturated: false });
    redact.reconcileSecrets("big:over", [filler(fits, 8)]);
    expect(redact.registryStats().saturated).toBe(true);
    expect(redact.registryStats().chars).toBe(redact.MAX_REGISTRY_CHARS);
  });

  test("character bound: limit + 1 in a single value saturates, limit - held is accepted", async () => {
    const redact = await freshRedact();
    const BIG = 16_384;
    const fits = redact.MAX_REGISTRY_CHARS / BIG;
    for (let i = 0; i < fits - 1; i += 1) redact.reconcileSecrets(`big:${i}`, [filler(i, BIG)]);
    redact.reconcileSecrets("last-fits", [filler(fits, BIG)]);
    expect(redact.registryStats().saturated).toBe(false);
    redact.releaseSecrets("last-fits");
    redact.reconcileSecrets("last-too-big", [filler(fits + 1, BIG + 1)]);
    expect(redact.registryStats().saturated).toBe(true);
  });

  test("the character budget is cumulative across many entries", async () => {
    const redact = await freshRedact();
    const SMALL = 1024;
    const count = redact.MAX_REGISTRY_CHARS / SMALL;
    for (let i = 0; i < count; i += 1) redact.reconcileSecrets(`s:${i}`, [filler(i, SMALL)]);
    expect(redact.registryStats()).toMatchObject({ entries: count, chars: redact.MAX_REGISTRY_CHARS, saturated: false });
    redact.reconcileSecrets("s:over", [filler(count, 8)]);
    expect(redact.registryStats().saturated).toBe(true);
  });
});

describe("rotation through the real file store (multi-account-core)", () => {
  let dir: string;
  let previous: string | undefined;

  beforeEach(async () => {
    dir = createTestDir();
    await fs.mkdir(dir, { recursive: true });
    previous = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
  });

  afterEach(async () => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = previous;
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("20 accounts x 5 rotations then removals leave the live credentials registered and the removed ones not", async () => {
    vi.resetModules();
    const redact = await import("../src/redact");
    const { AccountStore } = await import("../src/account-store");
    const store = new AccountStore("accounts.json");
    const ACCOUNTS = 20;
    const live = new Map<string, { access: string; refresh: string }>();
    const rotatedOut: string[] = [];

    for (let i = 0; i < ACCOUNTS; i += 1) {
      const creds = { access: fabricateKey(48), refresh: fabricateKey(48) };
      live.set(`uuid-${i}`, creds);
      await store.addAccount({
        uuid: `uuid-${i}`, refreshToken: creds.refresh, accessToken: creds.access, addedAt: i + 1, lastUsed: i + 1,
        enabled: true, planTier: "", consecutiveAuthFailures: 0, isAuthDisabled: false,
      });
    }
    for (let round = 0; round < 5; round += 1) {
      for (const [uuid, creds] of live) {
        rotatedOut.push(creds.refresh, creds.access);
        creds.refresh = fabricateKey(48);
        creds.access = fabricateKey(48);
        await store.mutateAccount(uuid, (account) => {
          account.refreshToken = creds.refresh;
          account.accessToken = creds.access;
        });
      }
    }
    for (const uuid of ["uuid-0", "uuid-1", "uuid-2"]) {
      const creds = live.get(uuid)!;
      rotatedOut.push(creds.refresh, creds.access);
      live.delete(uuid);
      await store.removeAccount(uuid);
    }

    expect(redact.registryStats().entries).toBeLessThanOrEqual(live.size * 2 + redact.IN_FLIGHT_SECRETS_PER_SOURCE);
    for (const old of rotatedOut) expect(redact.scrub(old), "rotated-out or removed credential must not be retained").toBe(old);
    for (const creds of live.values()) expect(redact.scrub(creds.refresh)).toBe(redact.REDACTED);
  });
});
