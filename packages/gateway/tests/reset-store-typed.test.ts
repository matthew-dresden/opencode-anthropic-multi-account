import { createServer, type Server } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket as WsClient } from "ws";
import type {
  AccountRecord,
  AccountResetStateInput,
  GatewayRequestContext,
  GatewayRoute,
  GatewayWebSocketContext,
  GatewayWebSocketMessage,
  ModelInfo,
  ProviderAdapter,
  ProviderId,
} from "@kyoli-gam/core";
import { MemoryAccountStore, StickyAccountPool } from "@kyoli-gam/core";
import { createGateway } from "../src";
import { NodeGatewayWebSocket } from "../src/websocket";

// Canary doctrine: every literal below is vendor-free and sub-threshold
// (canary-prefixed, never key-shaped, no long hex/alnum values).
const ADMIN_TOKEN = "canary-admin-token";
function adminRequest(path: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${ADMIN_TOKEN}`);
  return new Request(`http://127.0.0.1:2021${path}`, { ...init, headers });
}

function fakeProvider(input: {
  id: ProviderId;
  routes: GatewayRoute[];
  models: ModelInfo[];
  handle?: (context: GatewayRequestContext) => Promise<Response>;
  handleWebSocket?: (context: GatewayWebSocketContext) => Promise<void>;
}): ProviderAdapter {
  return {
    id: input.id,
    displayName: input.id,
    routes: input.routes,
    listModels: async () => input.models,
    handleRequest:
      input.handle ??
      (async () => Response.json({ provider: input.id })),
    handleWebSocket: input.handleWebSocket,
  };
}

// A store whose resetState silently fails for named accounts: the record the
// gateway tries to reset does not resolve (the losing-race failure mode the
// reset routes must surface, never paper over).
class FailingResetStore extends MemoryAccountStore {
  constructor(private readonly failIds: ReadonlySet<string>) {
    super();
  }
  override async resetState(
    id: string,
    input: AccountResetStateInput = {},
  ): Promise<AccountRecord | undefined> {
    if (this.failIds.has(id)) return undefined;
    return super.resetState(id, input);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, cause: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(cause)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function createExpiredFailure(store: MemoryAccountStore, provider: ProviderId = "codex"): Promise<string> {
  const account = await store.create({ provider, kind: "oauth" });
  await store.recordFailure(account.id, {
    status: 429,
    message: "expired canary limit",
    rateLimitResetAt: new Date(Date.now() - 60_000).toISOString(),
  });
  return account.id;
}

describe("B-W7-74: a malformed JSON body is a typed invalid body, never a misleading provider_not_resolved", () => {
  const anthropic = fakeProvider({
    id: "claude-code",
    routes: ["/v1/messages"],
    models: [],
  });

  it("a POST with truncated JSON to a provider route fails typed as invalid_json_body", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [anthropic],
    });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"model":"claude-code/claude-sonnet-4-5","messages":[',
    }));

    expect(response.status).toBe(400);
    const body = await response.json() as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe("invalid_json_body");
    expect(body.error?.message).toMatch(/json/i);
    expect(body.error?.type).not.toBe("provider_not_resolved");
  });

  it("a well-formed body still resolves the provider and routes (the guard)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [anthropic],
    });

    const response = await gateway.fetch(new Request("http://127.0.0.1:2021/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-code/claude-sonnet-4-5", messages: [] }),
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ provider: "claude-code" });
  });

  it("a POST with malformed JSON to an admin route fails typed as invalid_json_body", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/accounts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    }));

    expect(response.status).toBe(400);
    const body = await response.json() as { error?: { type?: string } };
    expect(body.error?.type).toBe("invalid_json_body");
  });
});

describe("B-W7-75: the peek timeout never leaves the first message consumed by a losing receiver", () => {
  let server: Server;
  let url: string;
  let client: WsClient | undefined;
  let handleUpgrade: ((request: IncomingMessage, socket: Socket, head: Buffer) => void) | undefined;

  beforeAll(async () => {
    server = createServer();
    server.on("upgrade", (request, socket, head) => {
      handleUpgrade?.(request as IncomingMessage, socket as Socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    try {
      client?.terminate();
    } catch {
      // already gone
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function openClient(path = "/backend-api/codex/responses"): Promise<WsClient> {
    const opened = new WsClient(`${url}${path}`);
    client = opened;
    await new Promise<void>((resolve, reject) => {
      opened.once("open", resolve);
      opened.once("error", reject);
    });
    return opened;
  }

  it("a message inside the peek window still reaches the provider through the preload (the guard)", async () => {
    const seen: GatewayWebSocketMessage[] = [];
    let releaseEntered: (() => void) | undefined;
    const providerEntered = new Promise<void>((resolve) => {
      releaseEntered = resolve;
    });
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handleWebSocket: async (context) => {
        releaseEntered?.();
        seen.push(await context.websocket.receive());
        seen.push(await context.websocket.receive());
      },
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });
    handleUpgrade = (request, socket, head) => {
      const gatewayWs = new NodeGatewayWebSocket(request, socket, head);
      const gatewayRequest = new Request(`http://127.0.0.1${request.url ?? "/"}`, {
        method: "GET",
        headers: request.headers as Record<string, string>,
      });
      void gateway.handleWebSocket(gatewayRequest, gatewayWs);
    };

    const client = await openClient();
    client.send("first");
    client.send("second");

    await withTimeout(providerEntered, 5_000, "the provider was never entered during the peek window");
    await withTimeout(new Promise<void>((resolve) => setTimeout(resolve, 50)), 1_000, "settle");
    expect(seen[0]).toEqual({ type: "text", data: "first" });
    expect(seen[1]).toEqual({ type: "text", data: "second" });
    client.close();
  });

  it("the first message sent after the peek timeout reaches the provider instead of dying in the losing receiver", async () => {
    const seen: GatewayWebSocketMessage[] = [];
    let releaseEntered: (() => void) | undefined;
    const providerEntered = new Promise<void>((resolve) => {
      releaseEntered = resolve;
    });
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handleWebSocket: async (context) => {
        releaseEntered?.();
        seen.push(await context.websocket.receive());
        seen.push(await context.websocket.receive());
      },
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });
    handleUpgrade = (request, socket, head) => {
      const gatewayWs = new NodeGatewayWebSocket(request, socket, head);
      const gatewayRequest = new Request(`http://127.0.0.1${request.url ?? "/"}`, {
        method: "GET",
        headers: request.headers as Record<string, string>,
      });
      void gateway.handleWebSocket(gatewayRequest, gatewayWs);
    };

    const client = await openClient();

    // Readiness, not a fixed sleep: the provider is only entered once the
    // peek window (2s) has lapsed without a message, so providerEntered
    // proves the timeout path ran before the first message is sent.
    await withTimeout(providerEntered, 8_000, "the provider was never entered; the peek never timed out");
    client.send("first");
    client.send("second");

    await withTimeout(
      new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (seen.length >= 2) {
            clearInterval(poll);
            resolve();
          }
        }, 10);
      }),
      5_000,
      `the provider never received both messages; it saw ${JSON.stringify(seen)}`,
    );
    expect(seen[0]).toEqual({ type: "text", data: "first" });
    expect(seen[1]).toEqual({ type: "text", data: "second" });
    client.close();
  });
});

describe("B-W7-77: a failed bulk resetState surfaces typed instead of vanishing from the results", () => {
  it("a resetState failure during reset-expired fails typed naming the account", async () => {
    const failIds = new Set<string>();
    const accounts = new FailingResetStore(failIds);
    const doomed = await createExpiredFailure(accounts);
    const healthy = await createExpiredFailure(accounts);
    failIds.add(doomed);

    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/accounts/reset-expired?provider=codex", { method: "POST" }),
    );

    expect(response.status).toBe(500);
    const body = await response.json() as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe("account_reset_failed");
    expect(body.error?.message).toContain(doomed);
    expect(body.error?.message).not.toContain(healthy);
  });

  it("a fully successful bulk reset still returns the reset records (the guard)", async () => {
    const accounts = new MemoryAccountStore();
    const expired = await createExpiredFailure(accounts);
    const gateway = createGateway({
      accounts,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(
      adminRequest("/admin/accounts/reset-expired?provider=codex", { method: "POST" }),
    );

    expect(response.status).toBe(200);
    const body = await response.json() as { data: Array<{ id: string }> };
    expect(body.data.map((record) => record.id)).toEqual([expired]);
  });
});

describe("B-W7-78: a failed local reset after consuming a Codex credit surfaces typed, never a stale record", () => {
  it("a resetState failure after a consumed credit fails typed instead of echoing the stale account", async () => {
    const failIds = new Set<string>();
    const accounts = new FailingResetStore(failIds);
    const account = await accounts.create({
      provider: "codex",
      kind: "oauth",
      credentials: {
        accessToken: "canary-access",
        accountId: "canary-chatgpt",
        expiresAt: Date.now() + 60 * 60 * 1000,
      },
    });
    failIds.add(account.id);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/wham/rate-limit-reset-credits")) {
        return Response.json({
          available_count: 1,
          credits: [{
            id: "canary-credit",
            status: "available",
            reset_type: "codex_rate_limits",
          }],
        });
      }
      if (url.endsWith("/wham/rate-limit-reset-credits/consume")) {
        void init;
        return Response.json({
          code: "reset",
          windows_reset: 1,
          credit: {
            id: "canary-credit",
            status: "redeemed",
            redeemed_at: "2026-12-05T00:00:00.000Z",
          },
        });
      }
      return Response.json({ error: { message: `unexpected fetch: ${url}` } }, { status: 500 });
    };

    try {
      const gateway = createGateway({
        accounts,
        providers: [],
        adminToken: ADMIN_TOKEN,
      });

      const response = await gateway.fetch(
        adminRequest(`/admin/accounts/${account.id}/codex-reset`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );

      expect(response.status).toBe(500);
      const body = await response.json() as { error?: { type?: string; message?: string } };
      expect(body.error?.type).toBe("account_reset_failed");
      expect(body.error?.message).toMatch(/consumed/i);
      expect(body.error?.message).toContain(account.id);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("B-W7-79: unconfigured admin stores fail typed instead of answering success-shaped empties", () => {
  it("listing sticky sessions without a store fails typed, never an empty 200 list", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/sticky-sessions"));

    expect(response.status).toBe(503);
    const body = await response.json() as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe("admin_store_not_configured");
    expect(body.error?.message).toMatch(/stickySessions/i);
  });

  it("deleting a sticky session without a store fails typed, never a 404 not-found", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/sticky-sessions/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "codex:oauth:canary-session" }),
    }));

    expect(response.status).toBe(503);
    const body = await response.json() as { error?: { type?: string } };
    expect(body.error?.type).toBe("admin_store_not_configured");
  });

  it("clearing sticky sessions without a store fails typed, never cleared-0", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/sticky-sessions/clear", {
      method: "POST",
    }));

    expect(response.status).toBe(503);
    const body = await response.json() as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe("admin_store_not_configured");
    expect(body.error?.message).toMatch(/stickySessions/i);
    expect(body as { deleted_count?: number }).not.toHaveProperty("deleted_count");
  });

  it("purging sticky sessions without a store fails typed, never cleared-0", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/sticky-sessions/purge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }));

    expect(response.status).toBe(503);
    const body = await response.json() as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe("admin_store_not_configured");
    expect(body.error?.message).toMatch(/stickySessions/i);
    expect(body as { deleted_count?: number }).not.toHaveProperty("deleted_count");
  });

  it("listing request logs without a store fails typed, never an empty 200 list", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/request-logs"));

    expect(response.status).toBe(503);
    const body = await response.json() as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe("admin_store_not_configured");
    expect(body.error?.message).toMatch(/requestLogs/i);
  });

  it("a configured sticky-session store still answers with real data (the guard)", async () => {
    const accounts = new MemoryAccountStore();
    await accounts.create({ provider: "codex", kind: "oauth" });
    const stickySessions = new StickyAccountPool(accounts);
    await stickySessions.select({
      provider: "codex",
      kind: "oauth",
      sessionKey: "canary-session-a",
    });
    const gateway = createGateway({
      accounts,
      stickySessions,
      providers: [],
      adminToken: ADMIN_TOKEN,
    });

    const response = await gateway.fetch(adminRequest("/admin/sticky-sessions"));

    expect(response.status).toBe(200);
    const body = await response.json() as { total: number };
    expect(body.total).toBe(1);
  });
});
