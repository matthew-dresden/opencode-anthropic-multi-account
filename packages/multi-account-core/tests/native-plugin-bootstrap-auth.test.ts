import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  __openCodeNativeBootstrapAuthTestUtils,
  syncOpenCodeNativeBootstrapAuth,
  isBootstrapAuthReadError,
  type OpenCodeNativeBootstrapAccount,
} from "../src/native-plugin-bootstrap-auth";
import type { PluginClient } from "../src/types";

class FakeStore {
  accounts: OpenCodeNativeBootstrapAccount[] = [];
  activeAccountUuid?: string;

  async load(): Promise<{ accounts: OpenCodeNativeBootstrapAccount[]; activeAccountUuid?: string }> {
    return {
      accounts: this.accounts,
      activeAccountUuid: this.activeAccountUuid,
    };
  }
}

function createClient(): PluginClient {
  return {
    auth: { set: vi.fn(async () => {}) },
    tui: { showToast: vi.fn(async () => {}) },
    app: { log: vi.fn(async () => {}) },
  };
}

describe("syncOpenCodeNativeBootstrapAuth", () => {
  let configDir: string;
  let previousConfigDir: string | undefined;

  beforeEach(async () => {
    previousConfigDir = process.env.OPENCODE_CONFIG_DIR;
    configDir = await fs.mkdtemp(join(process.cwd(), ".tmp-bootstrap-"));
    process.env.OPENCODE_CONFIG_DIR = configDir;
  });

  afterEach(async () => {
    if (previousConfigDir === undefined) {
      delete process.env.OPENCODE_CONFIG_DIR;
    } else {
      process.env.OPENCODE_CONFIG_DIR = previousConfigDir;
    }
    await fs.rm(configDir, { recursive: true, force: true });
  });

  test("syncs active stored account when auth.json is missing", async () => {
    const client = createClient();
    const store = new FakeStore();
    store.activeAccountUuid = "active";
    store.accounts.push({
      uuid: "active",
      refreshToken: "refresh",
      accessToken: "access",
      expiresAt: 123,
      enabled: true,
      isAuthDisabled: false,
    });

    const synced = await syncOpenCodeNativeBootstrapAuth({
      client,
      store,
      providerId: "openai",
    });

    expect(synced).toBe(true);
    expect(client.auth.set).toHaveBeenCalledWith({
      path: { id: "openai" },
      body: {
        type: "oauth",
        refresh: "refresh",
        access: "access",
        expires: 123,
      },
    });
  });

  test("does not overwrite newer auth.json credentials", async () => {
    const client = createClient();
    const store = new FakeStore();
    store.accounts.push({
      uuid: "older",
      refreshToken: "refresh-older",
      accessToken: "access-older",
      expiresAt: 123,
    });
    await fs.writeFile(join(configDir, "auth.json"), JSON.stringify({
      openai: {
        type: "oauth",
        refresh: "refresh-newer",
        access: "access-newer",
        expires: 456,
      },
    }), "utf-8");

    const synced = await syncOpenCodeNativeBootstrapAuth({
      client,
      store,
      providerId: "openai",
    });

    expect(synced).toBe(false);
    expect(client.auth.set).not.toHaveBeenCalled();
  });

  test("prefers active complete account", () => {
    const selected = __openCodeNativeBootstrapAuthTestUtils.selectBootstrapAccount([
      {
        uuid: "other",
        refreshToken: "refresh-other",
        accessToken: "access-other",
        expiresAt: 100,
      },
      {
        uuid: "active",
        refreshToken: "refresh-active",
        accessToken: "access-active",
        expiresAt: 200,
      },
    ], "active");

    expect(selected?.uuid).toBe("active");
  });
});

// B-W7-71: a corrupt or unreadable auth.json used to read as "no auth",
// so the bootstrap sync treated the corrupt file as empty and OVERWROTE
// the provider entry with the stored account - a misread that destroys
// the on-disk credential. File-level corruption now fails typed BEFORE
// any overwrite decision; a well-formed file that simply holds no entry
// for the provider keeps the legitimate overwrite path.
describe("B-W7-71: corrupt auth.json fails typed instead of reading as no-auth", () => {
  let configDir: string;
  let previousConfigDir: string | undefined;

  beforeEach(async () => {
    previousConfigDir = process.env.OPENCODE_CONFIG_DIR;
    configDir = await fs.mkdtemp(join(process.cwd(), ".tmp-bootstrap-"));
    process.env.OPENCODE_CONFIG_DIR = configDir;
  });

  afterEach(async () => {
    if (previousConfigDir === undefined) {
      delete process.env.OPENCODE_CONFIG_DIR;
    } else {
      process.env.OPENCODE_CONFIG_DIR = previousConfigDir;
    }
    await fs.rm(configDir, { recursive: true, force: true });
  });

  function createStoreWithAccount(): FakeStore {
    const store = new FakeStore();
    store.activeAccountUuid = "active";
    store.accounts.push({
      uuid: "active",
      refreshToken: "refresh-stored",
      accessToken: "access-stored",
      expiresAt: 123,
      enabled: true,
      isAuthDisabled: false,
    });
    return store;
  }

  test("a corrupt auth.json rejects typed and is never overwritten", async () => {
    const client = createClient();
    const store = createStoreWithAccount();
    const authPath = join(configDir, "auth.json");
    await fs.writeFile(authPath, "{ corrupt oauth payload", "utf-8");

    let caught: unknown;
    try {
      await syncOpenCodeNativeBootstrapAuth({ client, store, providerId: "openai" });
    } catch (error) {
      caught = error;
    }
    expect(isBootstrapAuthReadError(caught)).toBe(true);
    if (!isBootstrapAuthReadError(caught)) return;
    expect(caught.reason).toBe("corrupt");
    expect(caught.message).toMatch(/auth\.json/);
    expect(caught.message).toMatch(/overwrite/i);
    expect(caught.path).toBe(authPath);
    expect(client.auth.set).not.toHaveBeenCalled();
    // The corrupt bytes are not clobbered by the failed sync either.
    expect(await fs.readFile(authPath, "utf-8")).toBe("{ corrupt oauth payload");
  });

  test("an auth.json holding non-object JSON rejects typed and is never overwritten", async () => {
    const client = createClient();
    const store = createStoreWithAccount();
    await fs.writeFile(join(configDir, "auth.json"), '"just a string"', "utf-8");

    let caught: unknown;
    try {
      await syncOpenCodeNativeBootstrapAuth({ client, store, providerId: "openai" });
    } catch (error) {
      caught = error;
    }
    expect(isBootstrapAuthReadError(caught)).toBe(true);
    if (!isBootstrapAuthReadError(caught)) return;
    expect(caught.reason).toBe("corrupt");
    expect(client.auth.set).not.toHaveBeenCalled();
  });

  test("an auth.json holding an unreadable file rejects typed (EACCES)", async () => {
    const client = createClient();
    const store = createStoreWithAccount();
    const authPath = join(configDir, "auth.json");
    await fs.writeFile(authPath, JSON.stringify({ openai: { type: "oauth" } }), "utf-8");

    try {
      await fs.chmod(authPath, 0o000);
      let caught: unknown;
      try {
        await syncOpenCodeNativeBootstrapAuth({ client, store, providerId: "openai" });
      } catch (error) {
        caught = error;
      }
      expect(isBootstrapAuthReadError(caught)).toBe(true);
      if (!isBootstrapAuthReadError(caught)) return;
      expect(caught.reason).toBe("unreadable");
      expect(caught.code).toBe("EACCES");
    } finally {
      await fs.chmod(authPath, 0o600);
    }
    expect(client.auth.set).not.toHaveBeenCalled();
  });

  test("the guard: a well-formed auth.json with no entry for the provider still syncs", async () => {
    const client = createClient();
    const store = createStoreWithAccount();
    await fs.writeFile(join(configDir, "auth.json"), JSON.stringify({
      "other-provider": { type: "oauth", refresh: "refresh-other", access: "access-other", expires: 999 },
    }), "utf-8");

    const synced = await syncOpenCodeNativeBootstrapAuth({ client, store, providerId: "openai" });

    expect(synced).toBe(true);
    expect(client.auth.set).toHaveBeenCalledTimes(1);
  });
});
