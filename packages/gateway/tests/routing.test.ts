import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  GatewayRequestContext,
  GatewayRoute,
  GatewayWebSocketContext,
  GatewayWebSocketMessage,
  ModelInfo,
  ProviderAdapter,
  ProviderId,
} from "@kyoli-gam/core";
import { MemoryAccountStore } from "@kyoli-gam/core";
import { handleCodexClaudeBridgeRequest, handleCodexClaudeBridgeWebSocket } from "../src/codex-claude-bridge";
import { createGateway, serveGateway } from "../src";

describe("gateway routing", () => {
  // --- AzDO #2968: the dashboard assets root is validated once at startup ---

  it("fails fast when dashboardAssetsDir does not exist instead of answering silent 404s (AzDO 2968)", () => {
    const missing = join(tmpdir(), "kyoli-dashboard-missing-" + String(Date.now()));

    expect(() => createGateway({
      dashboardAssetsDir: missing,
      accounts: new MemoryAccountStore(),
      providers: [],
    })).toThrow(/dashboardAssetsDir/);
    expect(() => createGateway({
      dashboardAssetsDir: missing,
      accounts: new MemoryAccountStore(),
      providers: [],
    })).toThrow(missing);
  });

  it("fails fast when dashboardAssetsDir is a regular file instead of answering silent 404s (AzDO 2968)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kyoli-dashboard-file-"));
    try {
      const filePath = join(dir, "not-a-directory");
      await writeFile(filePath, "regular file", "utf8");

      expect(() => createGateway({
        dashboardAssetsDir: filePath,
        accounts: new MemoryAccountStore(),
        providers: [],
      })).toThrow(/not a directory|regular file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves dashboard index routes from bundled assets", async () => {
    const dashboardAssetsDir = await createDashboardFixture();
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    try {
      for (const path of ["/dashboard", "/dashboard/"]) {
        const response = await gateway.fetch(new Request(`http://127.0.0.1:2021${path}`));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/html");
        expect(await response.text()).toContain('<div id="root"></div>');
      }
    } finally {
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  it("serves dashboard assets with content types and cache headers", async () => {
    const dashboardAssetsDir = await createDashboardFixture();
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/dashboard/assets/app.js"));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/javascript");
      expect(response.headers.get("cache-control")).toContain("immutable");
      expect(await response.text()).toBe("console.log('dashboard');");
    } finally {
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  it.each(["GET", "HEAD"])("answers an unreadable (EACCES) dashboard asset on %s with a typed 500 naming the request path and errno, never a 404 (B-W7-139.1)", async (method) => {
    const dashboardAssetsDir = await createDashboardFixture();
    const assetPath = join(dashboardAssetsDir, "assets", "denied.js");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    try {
      await createUnreadableFile(assetPath);
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/dashboard/assets/denied.js", { method }));
      const text = await response.text();
      expect(response.status).toBe(500);
      const body = JSON.parse(text) as { error: { type: string; message: string } };
      expect(body.error.type).toBe("dashboard_asset_read_failed");
      expect(body.error.message).toContain("/dashboard/assets/denied.js");
      expect(body.error.message).toContain("EACCES");
      expect(text).not.toContain(dashboardAssetsDir);
      expect(text).not.toContain("    at ");
      expect(errorLog).toHaveBeenCalledTimes(1);
      const logged = String(errorLog.mock.calls[0]?.[0]);
      expect(logged).toContain("[kyoli-gam/gateway] dashboard asset read failed");
      expect(logged).toContain(JSON.stringify(assetPath));
      expect(logged).toContain("EACCES");
      expect(logged).toContain("check that the file is readable by the gateway process");
    } finally {
      errorLog.mockRestore();
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  // Each row: the decoded request name carries one class of control or
  // direction-override character; the file exists (and is unreadable) so the
  // failure reaches the error log, where the character must appear only in
  // its escaped form.
  it.each([
    ["newline, ESC and DEL", "x\nFAKE LOG LINE\u001b[31m\u007f.js", "x%0AFAKE%20LOG%20LINE%1B%5B31m%7F.js", ["\\n", "\\u001b", "\\u007f"]],
    ["C1 next-line U+0085", "c1\u0085.js", "c1%C2%85.js", ["\\u0085"]],
    ["C1 control-sequence-introducer U+009B", "c1\u009b.js", "c1%C2%9B.js", ["\\u009b"]],
    ["line separator U+2028", "ls\u2028.js", "ls%E2%80%A8.js", ["\\u2028"]],
    ["paragraph separator U+2029", "ps\u2029.js", "ps%E2%80%A9.js", ["\\u2029"]],
    ["bidi override U+202E", "bo\u202e.js", "bo%E2%80%AE.js", ["\\u202e"]],
    ["bidi isolate U+2066", "bi\u2066.js", "bi%E2%81%A6.js", ["\\u2066"]],
    ["bidi isolate end U+2069", "be\u2069.js", "be%E2%81%A9.js", ["\\u2069"]],
  ])("logs an attacker-chosen asset name escaped, never as raw control bytes: %s (B-W7-139.1 log injection)", async (_label, assetName, encodedName, escapedForms) => {
    const dashboardAssetsDir = await createDashboardFixture();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    try {
      await createUnreadableFile(join(dashboardAssetsDir, "assets", assetName));
      const response = await gateway.fetch(new Request(`http://127.0.0.1:2021/dashboard/assets/${encodedName}`));
      expect(response.status).toBe(500);
      expect(errorLog).toHaveBeenCalledTimes(1);
      const logged = String(errorLog.mock.calls[0]?.[0]);
      expect(logged).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
      for (const escaped of escapedForms) expect(logged).toContain(escaped);
    } finally {
      errorLog.mockRestore();
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  // Range-edge rows for the escape sets: C0 (0x01-0x1f; 0x00 is rejected
  // before the read), DEL+C1 (0x7f-0x9f), U+2028, U+2029, the bidi overrides
  // (U+202A-U+202E) and the bidi isolates (U+2066-U+2069). First, last and an
  // interior code point of each set must be escaped, every bidi code point
  // individually. The just-outside-the-edge rows (which include unassigned
  // code points no filesystem accepts as a file name) live in
  // dashboard-asset-classifier.test.ts, where the read is controlled.
  const escapedCodePoints = [
    0x01, 0x0d, 0x1b, 0x1f,
    0x7f, 0x80, 0x85, 0x9b, 0x9f,
    0x2028, 0x2029,
    0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
    0x2066, 0x2067, 0x2068, 0x2069,
  ];
  const hex = (codePoint: number) => `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;

  it.each(escapedCodePoints.map((codePoint) => [hex(codePoint), codePoint] as const))(
    "escapes %s in the logged asset path (B-W7-139.1 range edge)",
    async (_label, codePoint) => {
      const character = String.fromCodePoint(codePoint);
      const dashboardAssetsDir = await createDashboardFixture();
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const gateway = createGateway({ dashboardAssetsDir, accounts: new MemoryAccountStore(), providers: [] });

      try {
        await createUnreadableFile(join(dashboardAssetsDir, "assets", `e${character}.js`));
        const response = await gateway.fetch(
          new Request(`http://127.0.0.1:2021/dashboard/assets/e${encodeURIComponent(character)}.js`),
        );
        expect(response.status).toBe(500);
        expect(errorLog).toHaveBeenCalledTimes(1);
        const logged = String(errorLog.mock.calls[0]?.[0]);
        expect(logged).not.toContain(character);
        // C0 uses the JSON short or \u00XX form; everything else the \uXXXX form.
        const expected = codePoint < 0x20
          ? JSON.stringify(character).slice(1, -1)
          : `\\u${codePoint.toString(16).padStart(4, "0")}`;
        expect(logged).toContain(`e${expected}.js`);
      } finally {
        errorLog.mockRestore();
        await rm(dashboardAssetsDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["GET", "HEAD"])("serves an existing asset on %s with its headers, and the body only on GET (B-W7-139.1)", async (method) => {
    const dashboardAssetsDir = await createDashboardFixture();
    const gateway = createGateway({ dashboardAssetsDir, accounts: new MemoryAccountStore(), providers: [] });

    try {
      for (const [path, contentType, cacheControl, body] of [
        ["/dashboard/assets/app.js", "text/javascript", "public, max-age=31536000, immutable", "console.log('dashboard');"],
        ["/dashboard", "text/html", "no-store", '<!doctype html><title>Kyoli Dashboard</title><div id="root"></div>'],
      ] as const) {
        const response = await gateway.fetch(new Request(`http://127.0.0.1:2021${path}`, { method }));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain(contentType);
        expect(response.headers.get("cache-control")).toBe(cacheControl);
        expect(await response.text()).toBe(method === "GET" ? body : "");
      }
    } finally {
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["a path segment over the filename limit (ENAMETOOLONG)", `${"a".repeat(300)}.js`],
    ["a real subdirectory (EISDIR)", "subdir"],
    ["a symlink loop (ELOOP)", "loop"],
    ["a path routed through a regular file (ENOTDIR)", "app.js/nested.js"],
    ["a file that does not exist (ENOENT)", "missing.js"],
  ])("answers %s with a 404 and no error log (B-W7-139.1 client-addressable path shape)", async (_label, requestName) => {
    const dashboardAssetsDir = await createDashboardFixture();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    try {
      await mkdir(join(dashboardAssetsDir, "assets", "subdir"));
      await symlink("loop", join(dashboardAssetsDir, "assets", "loop"));
      const response = await gateway.fetch(new Request(`http://127.0.0.1:2021/dashboard/assets/${requestName}`));
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: { type: string } };
      expect(body.error.type).toBe("not_found");
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  it("falls back to the dashboard shell for nested dashboard routes", async () => {
    const dashboardAssetsDir = await createDashboardFixture();
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/dashboard/accounts/codex"));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toContain("Kyoli Dashboard");
    } finally {
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  it("does not route admin or api paths through the dashboard fallback", async () => {
    const dashboardAssetsDir = await createDashboardFixture();
    // B-W7-11 migration: the admin API is disabled without a configured
    // token; this row authorizes so it still asserts the routing shape
    // (a nonexistent admin path is a 404, never the dashboard fallback).
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
      adminToken: "test-admin",
    });

    try {
      const admin = await gateway.fetch(new Request("http://127.0.0.1:2021/admin/missing", {
        headers: { authorization: "Bearer test-admin" },
      }));
      const api = await gateway.fetch(new Request("http://127.0.0.1:2021/v1/not-dashboard"));

      expect(admin.status).toBe(404);
      expect(await admin.text()).not.toContain("Kyoli Dashboard");
      expect(api.status).toBe(404);
      expect(await api.text()).not.toContain("Kyoli Dashboard");
    } finally {
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  it("blocks dashboard asset path traversal", async () => {
    const dashboardAssetsDir = await createDashboardFixture();
    const gateway = createGateway({
      dashboardAssetsDir,
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    try {
      const response = await gateway.fetch(new Request("http://127.0.0.1:2021/dashboard/assets/..%2Findex.html"));
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("Kyoli Dashboard");
    } finally {
      await rm(dashboardAssetsDir, { recursive: true, force: true });
    }
  });

  it("treats an existing kyoli gateway on the same port as already running", async () => {
    const existing = createServer((request, response) => {
      if (request.url === "/health") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          ok: true,
          service: "kyoli-gam",
          mode: "gateway",
        }));
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    const port = await listen(existing);

    try {
      const server = await serveGateway({
        config: { host: "127.0.0.1", port },
        accounts: new MemoryAccountStore(),
        providers: [],
      });

      expect(server.alreadyRunning).toBe(true);
      expect(server.port).toBe(port);
      server.stop();
    } finally {
      await close(existing);
    }
  });

  it("rejects port conflicts held by another process", async () => {
    const existing = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ service: "not-kyoli" }));
    });
    const port = await listen(existing);

    try {
      await expect(serveGateway({
        config: { host: "127.0.0.1", port },
        accounts: new MemoryAccountStore(),
        providers: [],
      })).rejects.toThrow(`Port ${port} is already in use by another process`);
    } finally {
      await close(existing);
    }
  });

  it("keeps the server alive when a streamed response fails after headers are sent", async () => {
    const encoder = new TextEncoder();
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handle: async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_stream"}}\n\n',
            ));
            setTimeout(() => controller.error(new Error("simulated upstream stream failure")), 20);
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const server = await serveGateway({
      config: { host: "127.0.0.1", port: 0 },
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/backend-api/codex/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hello", stream: true }),
      });

      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("response.created");
      expect(text).toContain("response.failed");
      expect(text).toContain("data: [DONE]");

      const health = await fetch(`http://127.0.0.1:${server.port}/health`);
      expect(health.status).toBe(200);
      await expect(health.json()).resolves.toMatchObject({
        ok: true,
        service: "kyoli-gam",
        mode: "gateway",
      });
    } finally {
      server.stop(true);
    }
  });

  it("routes Anthropic-prefixed Claude messages to the Claude Code adapter", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          aliases: ["claude-code/claude-sonnet-4-5"],
          capabilities: ["messages"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "claude-code" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kyoli-session-id": "thread-1",
        },
        body: JSON.stringify({
          model: "anthropic/claude-sonnet-4-5",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ provider: "claude-code" });
    expect(seenContext?.route).toBe("/v1/messages");
    expect(seenContext?.model).toBe("anthropic/claude-sonnet-4-5");
    expect(seenContext?.sessionKey).toBe("header:thread-1");
    expect(seenContext?.body).toEqual({
      model: "anthropic/claude-sonnet-4-5",
      messages: [{ role: "user", content: "hello" }],
    });
  });

  it("routes native Codex backend requests to the Codex adapter", async () => {
    let seenRoute: GatewayRoute | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handle: async (context) => {
        seenRoute = context.route;
        return Response.json({ provider: "codex" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hello" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ provider: "codex" });
    expect(seenRoute).toBe("/backend-api/codex/responses");
  });

  it.each([
    {
      route: "/backend-api/codex/alpha/search",
      query: "?result_count=10",
      body: { query: "OpenAI official website" },
    },
    {
      route: "/backend-api/codex/memories/trace_summarize",
      query: "?source=memory",
      body: { model: "gpt-5.6", traces: [] },
    },
    {
      route: "/backend-api/codex/realtime/calls",
      query: "?intent=quicksilver&architecture=avas",
      body: { sdp: "v=0", session: { type: "realtime" } },
    },
  ] as const)("routes Codex control request $route without changing it", async ({ route, query, body }) => {
    const codex = fakeProvider({
      id: "codex",
      routes: [route],
      models: [],
      handle: async (context) => {
        expect(context.route).toBe(route);
        expect(new URL(context.request.url).search).toBe(query);
        expect(context.body).toEqual(body);
        return Response.json({ provider: "codex" });
      },
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request(`http://127.0.0.1:2021${route}${query}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

    expect(response.status).toBe(200);
  });

  it.each([
    {
      path: "/backend-api/codex/images/generations",
      route: "/v1/images/generations" as GatewayRoute,
      body: { model: "gpt-image-2", prompt: "a tiny icon" },
    },
    {
      path: "/backend-api/codex/images/edits",
      route: "/v1/images/edits" as GatewayRoute,
      body: {
        model: "gpt-image-2",
        prompt: "add a red hat",
        images: [{ image_url: "data:image/png;base64,aGVsbG8=" }],
      },
    },
  ])("routes $path through the existing Images API", async ({ path, route, body }) => {
    let seenContext: GatewayRequestContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: [route],
      models: [],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "codex" });
      },
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request(`http://127.0.0.1:2021${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.route).toBe(route);
    expect(new URL(seenContext?.request.url ?? "").pathname).toBe(path);
    expect(seenContext?.body).toEqual(body);
  });

  it("uses Codex session headers as sticky routing keys", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "codex" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-codex-session-id": "codex-thread-1",
        },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hello" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.sessionKey).toBe("header:codex-thread-1");
  });

  it("prefers Codex turn-state headers over broader Codex session headers", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "codex" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-codex-session-id": "codex-terminal-session",
          "x-codex-turn-state": "codex-turn-state",
        },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hello" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.sessionKey).toBe("header:codex-turn-state");
  });

  it("uses generic client session headers as sticky routing keys", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "claude-code" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-client-session-id": "claude-client-thread-1",
        },
        body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", messages: [] }),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.sessionKey).toBe("header:claude-client-thread-1");
  });

  it("routes native Codex compact requests to the Codex adapter", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses/compact"],
      models: [],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "codex" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          session_id: "codex-thread-compact",
        },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hello" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.route).toBe("/backend-api/codex/responses/compact");
    expect(seenContext?.sessionKey).toBe("header:codex-thread-compact");
  });

  it("uses prompt cache aliases as sticky routing keys when no session is present", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/v1/responses"],
      models: [
        {
          id: "openai/gpt-5.3-codex",
          provider: "codex",
          upstreamId: "gpt-5.3-codex",
          aliases: ["codex/gpt-5.3-codex"],
          capabilities: ["responses"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "codex" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5.3-codex",
          input: "hello",
          promptCacheKey: "thread_123",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.sessionKey).toBe("prompt_cache:thread_123");
  });

  it("uses the first Claude user message as a sticky key when no session is present", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          aliases: ["claude-code/claude-sonnet-4-5"],
          capabilities: ["messages"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "claude-code" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "anthropic/claude-sonnet-4-5",
          max_tokens: 1024,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "keep this conversation sticky" }],
            },
          ],
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.sessionKey).toMatch(/^prompt_cache:claude_first_user:[0-9a-f]{16}$/);
  });

  it("routes native Codex file finalize requests to the Codex adapter", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/files", "/backend-api/files/uploaded"],
      models: [],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "codex" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/files/file_123/uploaded", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ provider: "codex" });
    expect(seenContext?.route).toBe("/backend-api/files/uploaded");
    expect(seenContext?.sessionKey).toBe("fallback:anonymous:unknown-model");
  });

  it("routes OpenAI-style Responses requests by unprefixed Codex model alias", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/v1/responses"],
      models: [
        {
          id: "openai/gpt-5.3-codex",
          provider: "codex",
          upstreamId: "gpt-5.3-codex",
          capabilities: ["responses"],
          aliases: ["gpt-5.3-codex"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return Response.json({ provider: "codex" });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hello" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ provider: "codex" });
    expect(seenContext?.route).toBe("/v1/responses");
    expect(seenContext?.model).toBe("gpt-5.3-codex");
  });

  it("rejects models that do not resolve to an OAuth provider", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/gpt-5",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        type: "provider_not_resolved",
        message:
          "Provide a familiar provider model such as openai/gpt-5.3-codex or anthropic/claude-sonnet-5.",
      },
    });
  });

  it("rejects provider routes that the selected adapter does not support", async () => {
    const codex = fakeProvider({
      id: "codex",
      routes: ["/v1/responses"],
      models: [
        {
          id: "openai/test-codex",
          provider: "codex",
          upstreamId: "test-codex",
          aliases: ["codex/test-codex"],
          capabilities: ["responses"],
        },
      ],
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "openai/test-codex",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        type: "route_not_supported",
        message: "codex does not support /v1/messages.",
      },
    });
  });

  it("includes adapter models in /v1/models", async () => {
    const codex = fakeProvider({
      id: "codex",
      routes: ["/v1/responses"],
      models: [
        {
          id: "openai/test-codex",
          provider: "codex",
          upstreamId: "test-codex",
          displayName: "Test Codex",
          capabilities: ["responses"],
          aliases: ["test-codex", "codex/test-codex"],
        },
      ],
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/models"),
    );
    const payload = (await response.json()) as {
      data: Array<{ id: string; owned_by: string }>;
    };

    expect(response.status).toBe(200);
    expect(payload.data.some((model) => model.id === "openai/test-codex")).toBe(true);
  });

  it("serves native Codex CLI model catalog shape", async () => {
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [
        {
          id: "openai/test-codex",
          provider: "codex",
          upstreamId: "test-codex",
          displayName: "Test Codex",
          capabilities: ["responses", "tools", "reasoning", "codex"],
          aliases: ["test-codex"],
          metadata: {
            slug: "metadata-must-not-win",
            experimental_supported_tools: ["shell"],
            supported_reasoning_levels: [
              { effort: "max", description: "Maximum reasoning" },
              { effort: "ultra", description: "Native Codex Ultra" },
            ],
          },
        },
      ],
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/models"),
    );
    const payload = (await response.json()) as {
      models: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(payload.models.find((model) => model.slug === "test-codex")).toMatchObject({
      slug: "test-codex",
      display_name: "Test Codex",
      base_instructions: "You are Codex, a coding agent based on GPT-5.",
      supported_in_api: true,
      priority: 0,
      minimal_client_version: null,
      supports_parallel_tool_calls: true,
      supports_reasoning_summaries: true,
      shell_type: "shell_command",
      experimental_supported_tools: ["shell"],
      supported_reasoning_levels: [
        { effort: "max", description: "Maximum reasoning" },
        { effort: "ultra", description: "Native Codex Ultra" },
      ],
      prefer_websockets: true,
      visibility: "list",
    });
  });

  it("surfaces model catalog access errors instead of serving fallback models", async () => {
    const codex: ProviderAdapter = {
      id: "codex",
      displayName: "codex",
      routes: ["/backend-api/codex/responses"],
      listModels: async () => {
        throw Object.assign(new Error("workspace not allowlisted"), { status: 403 });
      },
      handleRequest: async () => Response.json({ ok: true }),
    };
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    for (const path of ["/v1/models", "/backend-api/codex/models"]) {
      const response = await gateway.fetch(new Request(`http://127.0.0.1:2021${path}`));
      const payload = await response.json();

      expect(response.status).toBe(403);
      expect(payload).toEqual({
        error: {
          type: "model_catalog_error",
          message: "workspace not allowlisted",
        },
      });
    }
  });

  it("exposes Codex fast service tier metadata for GPT models", async () => {
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [
        {
          id: "openai/gpt-5.5",
          provider: "codex",
          upstreamId: "gpt-5.5",
          displayName: "GPT-5.5",
          capabilities: ["responses", "tools", "reasoning", "codex"],
          aliases: ["gpt-5.5"],
        },
        {
          id: "openai/gpt-5.3-codex",
          provider: "codex",
          upstreamId: "gpt-5.3-codex",
          displayName: "GPT-5.3 Codex",
          capabilities: ["responses", "tools", "reasoning", "codex"],
          aliases: ["gpt-5.3-codex"],
        },
      ],
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/models"),
    );
    const payload = (await response.json()) as {
      models: Array<Record<string, unknown>>;
    };

    const gpt55 = payload.models.find((model) => model.slug === "gpt-5.5");
    expect(gpt55).toMatchObject({
      additional_speed_tiers: ["fast"],
      service_tiers: [
        {
          id: "priority",
          name: "Fast",
          description: "1.5x speed, increased usage",
        },
      ],
    });

    const codexModel = payload.models.find((model) => model.slug === "gpt-5.3-codex");
    expect(codexModel?.additional_speed_tiers).toEqual([]);
    expect(codexModel?.service_tiers).toEqual([]);
  });

  it("exposes Claude Code models as Codex-compatible virtual models without WebSocket preference", async () => {
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-5",
          displayName: "Claude Sonnet 5",
          capabilities: ["messages", "tools", "streaming", "reasoning", "claude-code"],
          aliases: ["claude-code/claude-sonnet-5"],
        },
      ],
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/models"),
    );
    const payload = (await response.json()) as {
      models: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(payload.models.find((model) => model.slug === "kyoli-claude/claude-sonnet-5")).toMatchObject({
      slug: "kyoli-claude/claude-sonnet-5",
      display_name: "Claude Sonnet 5 (Claude bridge)",
      supports_parallel_tool_calls: true,
      prefer_websockets: false,
      available_in_plans: ["claude-code"],
      visibility: "list",
    });
  });

  it("bridges virtual Claude Codex response requests through the Claude Code adapter", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          displayName: "Claude Sonnet 4.5",
          capabilities: ["messages", "tools", "streaming", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return new Response(
          [
            "event: message_start",
            'data: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[]}}',
            "",
            "event: content_block_start",
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
            "",
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}',
            "",
            "event: content_block_stop",
            'data: {"type":"content_block_stop","index":0}',
            "",
            "event: message_stop",
            'data: {"type":"message_stop"}',
            "",
            "",
          ].join("\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kyoli-claude/claude-sonnet-4-5",
          instructions: "stay brief",
          reasoning: { effort: "low" },
          input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
          tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
        }),
      }),
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(seenContext?.route).toBe("/v1/messages");
    expect(seenContext?.model).toBe("claude-code/claude-sonnet-4-5");
    expect(seenContext?.body).toMatchObject({
      model: "claude-code/claude-sonnet-4-5",
      stream: true,
      output_config: { effort: "low" },
      system: "stay brief",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "shell", input_schema: { type: "object" } }],
    });
    expect(text).toContain("response.created");
    expect(text).toContain("response.output_text.delta");
    expect(text).toContain('"delta":"hello"');
    expect(text).toContain("response.completed");
  });

  it("does not complete a virtual Claude Codex response when the upstream closes before message_stop", async () => {
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "streaming", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async () =>
        new Response(
          [
            "event: message_start",
            'data: {"type":"message_start","message":{"id":"msg_incomplete","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[]}}',
            "",
            "event: content_block_start",
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
            "",
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
            "",
            "",
          ].join("\n"),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kyoli-claude/claude-sonnet-4-5",
          input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
        }),
      }),
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain("response.created");
    expect(text).toContain('"delta":"partial"');
    expect(text).toContain("response.failed");
    expect(text).toContain('"message":"Claude bridge stream ended before message_stop."');
    expect(text).not.toContain("response.completed");
  });

  it("does not complete a virtual Claude Codex response after an upstream stream failure", async () => {
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "streaming", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async () =>
        new Response(
          [
            "event: message_start",
            'data: {"type":"message_start","message":{"id":"msg_failed","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[]}}',
            "",
            "event: error",
            'data: {"type":"error","error":{"type":"upstream_error","message":"stream failed"}}',
            "",
            "",
          ].join("\n"),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kyoli-claude/claude-sonnet-4-5",
          input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
        }),
      }),
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain("response.created");
    expect(text).toContain("response.failed");
    expect(text).toContain('"message":"stream failed"');
    expect(text).not.toContain("response.completed");
  });

  it("preserves HTTP 200 JSON terminal failures across response modes", async () => {
    const upstreamPayloads = [
      {
        type: "response.failed",
        response: {
          id: "resp_failed",
          status: "failed",
          output: [{
            id: "msg_partial",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "partial output" }],
          }],
          output_text: "partial output",
          error: {
            code: "server_error",
            message: "streaming JSON failed",
            param: "upstream",
          },
        },
      },
      {
        id: "msg_failed",
        type: "message",
        model: "claude-sonnet-4-5",
        error: { type: "overloaded_error", message: "non-streaming JSON failed" },
        content: [],
      },
      {
        error: { type: "overloaded_error", message: "compact JSON failed" },
      },
    ];
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "streaming", "claude-code"],
        },
      ],
      handle: async () => Response.json(upstreamPayloads.shift()),
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });
    const request = (route: "/backend-api/codex/responses" | "/backend-api/codex/responses/compact", stream?: boolean) =>
      gateway.fetch(
        new Request(`http://127.0.0.1:2021${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "kyoli-claude/claude-sonnet-4-5",
            input: "hello",
            ...(stream === undefined ? {} : { stream }),
          }),
        }),
      );

    const streaming = await request("/backend-api/codex/responses", true);
    const streamingText = await streaming.text();
    const createdFrame = streamingText
      .split("\n\n")
      .find((frame) => frame.includes("event: response.created"));
    expect(streaming.status).toBe(200);
    expect(createdFrame).toContain('"status":"in_progress"');
    expect(createdFrame).not.toContain('"error"');
    expect(streamingText).toContain("response.failed");
    expect(streamingText).toContain('"id":"resp_failed"');
    expect(streamingText).toContain('"output_text":"partial output"');
    expect(streamingText).toContain('"code":"server_error"');
    expect(streamingText).toContain('"type":"upstream_error"');
    expect(streamingText).toContain('"param":"upstream"');
    expect(streamingText).toContain('"message":"streaming JSON failed"');
    expect(streamingText).not.toContain("response.completed");

    const nonStreaming = await request("/backend-api/codex/responses", false);
    await expect(nonStreaming.json()).resolves.toMatchObject({
      status: "failed",
      error: { type: "overloaded_error", message: "non-streaming JSON failed" },
    });

    const compact = await request("/backend-api/codex/responses/compact");
    await expect(compact.json()).resolves.toMatchObject({
      object: "response.compaction",
      type: "response.compact",
      status: "failed",
      error: { type: "overloaded_error", message: "compact JSON failed" },
    });
  });

  it("bridges virtual Claude compact requests through a non-streaming Claude Code request", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "streaming", "claude-code"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return Response.json({
          id: "msg_compact",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Summary" }],
        });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kyoli-claude/claude-sonnet-4-5",
          input: "long conversation",
        }),
      }),
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(seenContext?.route).toBe("/v1/messages");
    expect(seenContext?.body).toMatchObject({
      model: "claude-code/claude-sonnet-4-5",
      stream: false,
      messages: [{ role: "user", content: "long conversation" }],
    });
    expect(payload).toMatchObject({
      object: "response.compaction",
      type: "response.compact",
      status: "completed",
    });
    expect(JSON.stringify(payload)).toContain("Summary");
  });

  it("bridges virtual Claude Codex WebSocket response.create messages before Codex account selection", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "tools", "streaming", "claude-code"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return new Response(
          [
            "event: message_start",
            'data: {"type":"message_start","message":{"id":"msg_ws","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[]}}',
            "",
            "event: content_block_start",
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
            "",
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ws hello"}}',
            "",
            "event: content_block_stop",
            'data: {"type":"content_block_stop","index":0}',
            "",
            "event: message_stop",
            'data: {"type":"message_stop"}',
            "",
            "",
          ].join("\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handleWebSocket: async () => {
        throw new Error("Codex adapter should not receive kyoli-claude WebSocket messages");
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex, claude],
    });

    const websocket = fakeWebSocket([
      {
        type: "text",
        data: JSON.stringify({
          type: "response.create",
          response: {
            model: "kyoli-claude/claude-sonnet-4-5",
            instructions: "stay brief",
            input: "hello",
          },
        }),
      },
      { type: "close" },
    ]);
    await gateway.handleWebSocket(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        headers: { "x-codex-session-id": "claude-ws-thread" },
      }),
      websocket,
    );

    expect(websocket.accepted).toBe(true);
    expect(seenContext?.route).toBe("/v1/messages");
    expect(seenContext?.model).toBe("claude-code/claude-sonnet-4-5");
    expect(seenContext?.sessionKey).toBe("header:claude-ws-thread");
    expect(seenContext?.body).toMatchObject({
      model: "claude-code/claude-sonnet-4-5",
      stream: true,
      system: "stay brief",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(websocket.sentText.join("\n")).toContain("response.output_text.delta");
    expect(websocket.sentText.join("\n")).toContain("ws hello");
  });

  it("does not complete a virtual Claude Codex response when the upstream 200 JSON is unparseable (B-W7-20)", async () => {
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "streaming", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async () =>
        new Response("<<unparseable-upstream-body>>", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kyoli-claude/claude-sonnet-4-5",
          input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
        }),
      }),
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain("response.failed");
    expect(text).toContain('"type":"upstream_error"');
    expect(text).toContain("unparseable");
    expect(text).not.toContain("response.completed");
  });

  it("does not fabricate a completed empty response when the upstream 200 JSON is unparseable in non-streaming mode (B-W7-20)", async () => {
    const upstreamBodies = ["<<unparseable-upstream-body>>", "null"];
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async () =>
        new Response(upstreamBodies.shift()!, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });
    const request = () =>
      gateway.fetch(
        new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "kyoli-claude/claude-sonnet-4-5",
            input: "hi",
            stream: false,
          }),
        }),
      );

    for (const _ of [...upstreamBodies]) {
      const response = await request();
      const payload = (await response.json()) as Record<string, unknown>;
      expect(response.status).toBe(200);
      expect(payload.status).toBe("failed");
      expect(payload.error).toMatchObject({ type: "upstream_error" });
      expect(JSON.stringify(payload)).toContain("unparseable");
    }
  });

  it("does not complete a virtual Claude compact when the upstream 200 JSON is unparseable (B-W7-20)", async () => {
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async () =>
        new Response("<<unparseable-upstream-body>>", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kyoli-claude/claude-sonnet-4-5",
          input: "long conversation",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      object: "response.compaction",
      type: "response.compact",
      status: "failed",
      error: { type: "upstream_error" },
    });
  });

  it("fails typed when Claude bridge images cannot be converted instead of silently dropping them (B-W7-80)", async () => {
    let providerCalled = false;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async () => {
        providerCalled = true;
        return Response.json({
          id: "msg_img",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "seen" }],
        });
      },
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });
    const imageForms = [
      { type: "input_image", image_url: "https://example.com/cat.png" },
      { type: "input_image" },
      { type: "input_image", image_url: "data:text/plain,not-base64" },
    ];

    for (const imageForm of imageForms) {
      const response = await gateway.fetch(
        new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "kyoli-claude/claude-sonnet-4-5",
            input: [{
              role: "user",
              content: [{ type: "input_text", text: "what is this?" }, imageForm],
            }],
            stream: false,
          }),
        }),
      );

      expect(response.status, `expected 400 for ${JSON.stringify(imageForm)}`).toBe(400);
      const payload = (await response.json()) as { error: { type: string; message: string } };
      expect(payload.error).toMatchObject({ type: "invalid_request" });
      expect(payload.error.message).toMatch(/image/i);
    }
    expect(providerCalled).toBe(false);
  });

  it("still bridges base64 image data URLs into Claude image blocks (the B-W7-80 guard)", async () => {
    let seenContext: GatewayRequestContext | undefined;
    const claude = fakeProvider({
      id: "claude-code",
      routes: ["/v1/messages"],
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          provider: "claude-code",
          upstreamId: "claude-sonnet-4-5",
          capabilities: ["messages", "claude-code"],
          aliases: ["claude-code/claude-sonnet-4-5"],
        },
      ],
      handle: async (context) => {
        seenContext = context;
        return Response.json({
          id: "msg_img_ok",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "seen" }],
        });
      },
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claude],
    });

    const response = await gateway.fetch(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-codex-session-id": "claude-bridge-canary-b7d80",
        },
        body: JSON.stringify({
          model: "kyoli-claude/claude-sonnet-4-5",
          input: [{
            role: "user",
            content: [
              { type: "input_text", text: "what is this?" },
              { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" },
            ],
          }],
          stream: false,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(seenContext?.body).toMatchObject({
      model: "claude-code/claude-sonnet-4-5",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
        ],
      }],
    });
  });

  const malformedContentCases: Array<{ label: string; upstream: Record<string, unknown>; described: string; echoes: string[] }> = [
    { label: "missing", upstream: {}, described: "missing", echoes: [] },
    { label: "null", upstream: { content: null }, described: "null", echoes: [] },
    { label: "number", upstream: { content: 424242 }, described: "a number", echoes: ["424242"] },
    { label: "object", upstream: { content: { leak: "leak-me" } }, described: "an object", echoes: ["leak-me"] },
    { label: "boolean", upstream: { content: true }, described: "a boolean", echoes: [] },
    { label: "string", upstream: { content: "oops" }, described: "a string", echoes: ["oops"] },
  ];

  for (const malformed of malformedContentCases) {
    it(`fails typed when the upstream Claude message content is ${malformed.label} instead of completing an empty message, in every response mode (B-W7-139.4)`, async () => {
      const gateway = createGateway({
        accounts: new MemoryAccountStore(),
        providers: [claudeBridgeProvider(async () =>
          Response.json({ id: "msg_bad_content", model: "claude-sonnet-4-5", ...malformed.upstream }))],
      });
      const expectedMessage = `content is ${malformed.described}, expected an array of content blocks`;

      const nonStreaming = (await (await gateway.fetch(codexBridgeRequest({ input: "hi", stream: false }))).json()) as {
        status: string;
        output_text: string;
        error: { type: string; message: string };
      };
      expect(nonStreaming.status).toBe("failed");
      expect(nonStreaming.output_text).toBe("");
      expect(nonStreaming.error.type).toBe("upstream_error");
      expect(nonStreaming.error.message).toContain(expectedMessage);
      expect(nonStreaming.error.message).toContain("Retry the request; if it persists, the upstream response format has changed.");
      for (const echoed of malformed.echoes) expect(nonStreaming.error.message).not.toContain(echoed);

      const streamText = await (await gateway.fetch(codexBridgeRequest({ input: "hi", stream: true }))).text();
      const failed = parseSseEvents(streamText).filter((event) => event.event === "response.failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]?.data).toMatchObject({
        response: { status: "failed", error: { type: "upstream_error" } },
      });
      expect(JSON.stringify(failed[0]?.data)).toContain(expectedMessage);
      expect(streamText).not.toContain("response.completed");
      for (const echoed of malformed.echoes) expect(streamText).not.toContain(echoed);

      const compactResponse = await gateway.fetch(new Request("http://127.0.0.1:2021/backend-api/codex/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kyoli-claude/claude-sonnet-4-5", input: "long conversation" }),
      }));
      const compact = (await compactResponse.json()) as { status: string; error: { type: string; message: string } };
      expect(compact.status).toBe("failed");
      expect(compact.error.type).toBe("upstream_error");
      expect(compact.error.message).toContain(expectedMessage);
      for (const echoed of malformed.echoes) expect(compact.error.message).not.toContain(echoed);
    });
  }

  it("keeps an upstream-reported error envelope's own failure when it carries no content (the B-W7-139.4 guard)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () =>
        Response.json({ type: "error", error: { type: "overloaded_error", message: "upstream is busy" } }))],
    });

    const payload = (await (await gateway.fetch(codexBridgeRequest({ input: "hi", stream: false }))).json()) as {
      status: string;
      error: { type: string; message: string };
    };

    expect(payload.status).toBe("failed");
    expect(payload.error).toMatchObject({ type: "overloaded_error", message: "upstream is busy" });
  });

  it("still completes upstream Claude messages whose content is an array, including an empty one (the B-W7-139.4 guard)", async () => {
    const bodies = [
      { id: "msg_ok", model: "claude-sonnet-4-5", content: [{ type: "text", text: "fine" }] },
      { id: "msg_empty", model: "claude-sonnet-4-5", content: [] },
    ];
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => Response.json(bodies.shift()))],
    });

    const first = (await (await gateway.fetch(codexBridgeRequest({ input: "hi", stream: false }))).json()) as Record<string, unknown>;
    const second = (await (await gateway.fetch(codexBridgeRequest({ input: "hi", stream: false }))).json()) as Record<string, unknown>;

    expect(first).toMatchObject({ status: "completed", output_text: "fine" });
    expect(second).toMatchObject({ status: "completed", output_text: "" });
  });

  const sseMessageStart =
    'data: {"type":"message_start","message":{"id":"msg_corrupt","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[]}}';
  const sseBlockStart = 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}';
  const sseMessageStop = 'data: {"type":"message_stop"}';

  async function bridgeStreamEvents(lines: string[]): Promise<{ text: string; events: SseEvent[] }> {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => sseResponse(lines))],
    });
    const response = await gateway.fetch(codexBridgeRequest({ input: "hi" }));
    expect(response.status).toBe(200);
    const text = await response.text();
    return { text, events: parseSseEvents(text) };
  }

  it("fails the virtual Claude stream when a non-empty SSE data frame is corrupt instead of completing truncated output (B-W7-139.5)", async () => {
    const { text, events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", sseBlockStart, "",
      "event: content_block_delta", "data: {broken", "",
      "event: message_stop", sseMessageStop, "",
      "",
    ]);

    const failed = events.filter((event) => event.event === "response.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({
      type: "response.failed",
      response: { status: "failed", error: { type: "upstream_error" } },
    });
    expect(JSON.stringify(failed[0]?.data)).toContain("Claude bridge stream carried a corrupt SSE data frame (7 bytes)");
    expect(JSON.stringify(failed[0]?.data)).toContain(
      "Retry the request; if it persists, check the upstream connection for truncation or proxy interference.",
    );
    expect(text).not.toContain("{broken");
    expect(events.map((event) => event.event)).not.toContain("response.completed");
  });

  it("never emits response.completed after a corrupt frame that arrives after message_stop (B-W7-139.5)", async () => {
    const { events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", sseBlockStart, "",
      "event: message_stop", sseMessageStop, "",
      "event: content_block_delta", "data: {broken", "",
      "",
    ]);

    const names = events.map((event) => event.event);
    expect(names.filter((name) => name === "response.failed")).toHaveLength(1);
    expect(names).not.toContain("response.completed");
    expect(events.find((event) => event.event === "response.failed")?.data).toMatchObject({
      response: { status: "failed", error: { type: "upstream_error" } },
    });
  });

  it("emits exactly one response.failed for several corrupt frames and reports the UTF-8 byte count, not the character count (B-W7-139.5)", async () => {
    const { events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_delta", "data: {broken \u2603", "",
      "event: content_block_delta", "data: more-garbage", "",
      "event: message_stop", sseMessageStop, "",
      "",
    ]);

    const failed = events.filter((event) => event.event === "response.failed");
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed[0]?.data)).toContain("corrupt SSE data frame (11 bytes)");
    expect(events.map((event) => event.event)).not.toContain("response.completed");
  });

  const legitimateSseShapes: Array<{ label: string; raw: string; outcome: "completed" | "upstream-error" }> = [
    {
      label: "CRLF framing",
      raw: [
        "event: message_start", sseMessageStart, "",
        "event: content_block_start", sseBlockStart, "",
        "event: content_block_delta", 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"whole"}}', "",
        "event: message_stop", sseMessageStop, "", "",
      ].join("\r\n"),
      outcome: "completed",
    },
    {
      label: "a data payload split across several data lines",
      raw: [
        "event: message_start", sseMessageStart, "",
        "event: content_block_start", sseBlockStart, "",
        "event: content_block_delta",
        'data: {"type":"content_block_delta","index":0,',
        'data: "delta":{"type":"text_delta","text":"whole"}}', "",
        "event: message_stop", sseMessageStop, "", "",
      ].join("\n"),
      outcome: "completed",
    },
    {
      label: "data lines without a space after the colon",
      raw: [
        "event: message_start", sseMessageStart.replace("data: ", "data:"), "",
        "event: content_block_start", sseBlockStart.replace("data: ", "data:"), "",
        "event: content_block_delta", 'data:{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"whole"}}', "",
        "event: message_stop", sseMessageStop.replace("data: ", "data:"), "", "",
      ].join("\n"),
      outcome: "completed",
    },
    {
      label: "an Anthropic error frame",
      raw: [
        "event: message_start", sseMessageStart, "",
        "event: error", 'data: {"type":"error","error":{"type":"overloaded_error","message":"upstream is busy"}}', "",
        "event: message_stop", sseMessageStop, "", "",
      ].join("\n"),
      outcome: "upstream-error",
    },
  ];

  for (const shape of legitimateSseShapes) {
    it(`handles ${shape.label} as a legitimate SSE shape, never as a corrupt frame (the B-W7-139.5 guard)`, async () => {
      const gateway = createGateway({
        accounts: new MemoryAccountStore(),
        providers: [claudeBridgeProvider(async () =>
          new Response(shape.raw, { headers: { "content-type": "text/event-stream" } }))],
      });

      const text = await (await gateway.fetch(codexBridgeRequest({ input: "hi" }))).text();
      const events = parseSseEvents(text);
      const names = events.map((event) => event.event);

      expect(text).not.toContain("corrupt SSE data frame");
      if (shape.outcome === "completed") {
        expect(text).toContain('"delta":"whole"');
        expect(names).toContain("response.completed");
        expect(names).not.toContain("response.failed");
      } else {
        expect(names).not.toContain("response.completed");
        expect(events.find((event) => event.event === "response.failed")?.data).toMatchObject({
          response: { status: "failed", error: { type: "overloaded_error", message: "upstream is busy" } },
        });
      }
    });
  }

  it("still completes the virtual Claude stream across every legitimate non-JSON SSE frame (the B-W7-139.5 guard)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () =>
        sseResponse([
          ": keepalive comment",
          "",
          "event: ping",
          "data:",
          "",
          "event: message_start",
          'data: {"type":"message_start","message":{"id":"msg_clean","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[]}}',
          "",
          "event: content_block_start",
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          "",
          "event: content_block_delta",
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"whole"}}',
          "",
          "event: message_stop",
          'data: {"type":"message_stop"}',
          "",
          "data: [DONE]",
          "",
          "",
        ]))],
    });

    const response = await gateway.fetch(codexBridgeRequest({ input: "hi" }));
    const text = await response.text();

    expect(text).toContain('"delta":"whole"');
    expect(text).toContain("response.completed");
    expect(text).not.toContain("response.failed");
  });

  it("rejects bridged tool-call arguments that are not a JSON object and never sends a substituted empty input upstream (B-W7-139.6)", async () => {
    let providerCalled = false;
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => {
        providerCalled = true;
        return Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ran" }] });
      })],
    });
    const badArguments = ["{not json", "[1,2]", '"str"', "42", "null", 7, null, [1, 2], true, false];

    for (const args of badArguments) {
      const response = await gateway.fetch(codexBridgeRequest({
        input: [
          { role: "user", content: [{ type: "input_text", text: "go" }] },
          { type: "function_call", call_id: "call_bad_1", name: "shell_command", arguments: args },
        ],
        stream: false,
      }));

      expect(response.status, `expected 400 for arguments ${JSON.stringify(args)}`).toBe(400);
      const payload = (await response.json()) as { error: { type: string; message: string } };
      expect(payload.error.type).toBe("invalid_request");
      expect(payload.error.message).toContain("call_bad_1");
      expect(payload.error.message).toContain("shell_command");
      expect(payload.error.message).not.toContain("not json");
      expect(payload.error.message).toContain("truncated earlier tool call");
    }
    expect(providerCalled).toBe(false);
  });

  const toolArgumentsRemediation =
    'Send the arguments as a JSON object string, e.g. "{}" for a call without arguments. This item may be a truncated earlier tool call replayed from the conversation history.';

  it("names the default tool and the <none> placeholder when a bad-arguments call carries no name or call_id (B-W7-139.6)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] }))],
    });
    const messageFor = async (item: Record<string, unknown>): Promise<string> => {
      const response = await gateway.fetch(codexBridgeRequest({
        input: [{ type: "function_call", arguments: "{not json", ...item }],
        stream: false,
      }));
      expect(response.status).toBe(400);
      return ((await response.json()) as { error: { message: string } }).error.message;
    };

    await expect(messageFor({ call_id: "call_named" })).resolves.toBe(
      `Claude bridge function_call arguments are not a valid JSON object (call_id call_named, tool tool). ${toolArgumentsRemediation}`,
    );
    await expect(messageFor({ name: "shell_command" })).resolves.toBe(
      `Claude bridge function_call arguments are not a valid JSON object (call_id <none>, tool shell_command). ${toolArgumentsRemediation}`,
    );
    await expect(messageFor({ id: "item_fallback", name: "shell_command" })).resolves.toBe(
      `Claude bridge function_call arguments are not a valid JSON object (call_id item_fallback, tool shell_command). ${toolArgumentsRemediation}`,
    );
  });

  it("bounds the client-supplied call_id and tool name echoed in the 400 message (B-W7-139.6)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] }))],
    });

    const response = await gateway.fetch(codexBridgeRequest({
      input: [{
        type: "function_call",
        call_id: "c".repeat(10_000),
        name: "n".repeat(10_000),
        arguments: "{not json",
      }],
      stream: false,
    }));
    const message = ((await response.json()) as { error: { message: string } }).error.message;

    expect(response.status).toBe(400);
    expect(message.startsWith("Claude bridge function_call arguments are not a valid JSON object (call_id cccc")).toBe(true);
    expect(message).toContain("c\u2026, tool n");
    expect(message).toContain("n\u2026)");
    expect(message.length).toBeLessThan(1_000);
  });

  it("still bridges valid, empty, and absent tool-call arguments upstream (the B-W7-139.6 guard)", async () => {
    const seenInputs: unknown[] = [];
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async (context) => {
        const messages = (context.body as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages;
        seenInputs.push(messages.flatMap((message) => message.content).find((block) => block.type === "tool_use")?.input);
        return Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ran" }] });
      })],
    });

    for (const args of ['{"cmd":"ls"}', "{}", "", undefined, "  ", { cmd: "ls" }]) {
      const response = await gateway.fetch(codexBridgeRequest({
        input: [
          { role: "user", content: [{ type: "input_text", text: "go" }] },
          { type: "function_call", call_id: "call_ok_1", name: "shell_command", arguments: args },
        ],
        stream: false,
      }));
      expect(response.status).toBe(200);
    }

    expect(seenInputs).toEqual([{ cmd: "ls" }, {}, {}, {}, {}, { cmd: "ls" }]);
  });

  const streamedToolUse = (
    input: string,
    deltas: string[],
    identity = '"id":"toolu_1","name":"shell_command",',
  ): string[] => [
    "event: message_start", sseMessageStart, "",
    "event: content_block_start",
    `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use",${identity}"input":${input}}}`, "",
    "event: ping", 'data: {"type":"ping"}', "",
    ...deltas.flatMap((partial) => [
      "event: content_block_delta",
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: partial } })}`,
      "",
    ]),
    "event: content_block_stop", 'data: {"type":"content_block_stop","index":0}', "",
    "event: message_stop", sseMessageStop, "",
    "",
  ];

  it("emits valid JSON arguments for a streamed tool call built from input_json_delta fragments (B-W7-139.6 producer)", async () => {
    const { events } = await bridgeStreamEvents(streamedToolUse("{}", ['{"cm', 'd":"l', 's","n":2}']));
    const expected = '{"cmd":"ls","n":2}';

    const argumentsDone = events.find((event) => event.event === "response.function_call_arguments.done");
    const itemDone = events.find((event) => event.event === "response.output_item.done");
    const completed = events.find((event) => event.event === "response.completed");

    expect(argumentsDone?.data.arguments).toBe(expected);
    expect((itemDone?.data.item as { arguments: string }).arguments).toBe(expected);
    expect(((completed?.data.response as { output: Array<{ arguments: string }> }).output)[0]?.arguments).toBe(expected);
  });

  it("accepts a streamed tool call replayed as a function_call item and sends its parsed input upstream (the B-W7-139.6 round trip)", async () => {
    const upstreamBodies: unknown[] = [];
    const responses = [
      () => sseResponse(streamedToolUse("{}", ['{"cm', 'd":"l', 's","n":2}'])),
      () => Response.json({ id: "msg_next", model: "claude-sonnet-4-5", content: [{ type: "text", text: "ok" }] }),
    ];
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async (context) => {
        upstreamBodies.push(context.body);
        return responses.shift()!();
      })],
    });

    const first = await (await gateway.fetch(codexBridgeRequest({ input: "go" }))).text();
    const item = parseSseEvents(first).find((event) => event.event === "response.output_item.done")?.data.item;
    const replay = await gateway.fetch(codexBridgeRequest({
      input: [{ role: "user", content: [{ type: "input_text", text: "go" }] }, item],
      stream: false,
    }));

    expect(replay.status).toBe(200);
    const messages = (upstreamBodies[1] as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages;
    expect(messages.flatMap((message) => message.content).find((block) => block.type === "tool_use")).toMatchObject({
      id: "toolu_1",
      name: "shell_command",
      input: { cmd: "ls", n: 2 },
    });
  });

  it("keeps the seeded input of a tool call that streams no input_json_delta, in every emitted copy (the B-W7-139.6 producer guard)", async () => {
    const cases = [
      { input: "{}", expected: "{}" },
      { input: '{"a":1}', expected: '{"a":1}' },
    ];

    for (const { input, expected } of cases) {
      const { events } = await bridgeStreamEvents(streamedToolUse(input, []));
      const argumentsDone = events.find((event) => event.event === "response.function_call_arguments.done");
      const itemDone = events.find((event) => event.event === "response.output_item.done");
      const completed = events.find((event) => event.event === "response.completed");

      expect(argumentsDone?.data.arguments, input).toBe(expected);
      expect((itemDone?.data.item as { arguments: string }).arguments, input).toBe(expected);
      expect(((completed?.data.response as { output: Array<{ arguments: string }> }).output)[0]?.arguments, input).toBe(expected);
    }
  });

  it("emits the streamed tool call item with its id, call_id, name, and output index on every event (the B-W7-139.6 producer guard)", async () => {
    const { events } = await bridgeStreamEvents(streamedToolUse("{}", ['{"cmd":', '"ls"}']));
    const byName = (name: string) => events.filter((event) => event.event === name).map((event) => event.data);

    expect(byName("response.output_item.added")).toEqual([{
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "toolu_1", type: "function_call", call_id: "toolu_1", name: "shell_command", arguments: "{}" },
    }]);
    expect(byName("response.function_call_arguments.delta")).toEqual([
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "toolu_1", call_id: "toolu_1", name: "shell_command", delta: '{"cmd":' },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "toolu_1", call_id: "toolu_1", name: "shell_command", delta: '"ls"}' },
    ]);
    expect(byName("response.function_call_arguments.done")).toEqual([{
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "toolu_1",
      call_id: "toolu_1",
      name: "shell_command",
      arguments: '{"cmd":"ls"}',
    }]);
    expect(byName("response.output_item.done")).toEqual([{
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "toolu_1", type: "function_call", call_id: "toolu_1", name: "shell_command", arguments: '{"cmd":"ls"}' },
    }]);
  });

  it("defaults a streamed tool_use without a name to tool (the B-W7-139.6 producer guard)", async () => {
    const { events } = await bridgeStreamEvents(streamedToolUse("{}", ['{"a":1}'], '"id":"toolu_noname",'));

    const added = events.find((event) => event.event === "response.output_item.added")?.data.item;
    const done = events.find((event) => event.event === "response.function_call_arguments.done")?.data;
    expect(added).toMatchObject({ id: "toolu_noname", call_id: "toolu_noname", name: "tool" });
    expect(done).toMatchObject({ name: "tool", arguments: '{"a":1}' });
  });

  it("types the stream-ended-before-message_stop failure as upstream_error (B-W7-139.5)", async () => {
    const { events } = await bridgeStreamEvents(["event: message_start", sseMessageStart, "", ""]);

    const failed = events.filter((event) => event.event === "response.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({
      response: { status: "failed", error: { type: "upstream_error", message: "Claude bridge stream ended before message_stop." } },
    });
    expect(events.map((event) => event.event)).not.toContain("response.completed");
  });

  it("handles an EOF tail that carries only a data line, valid or corrupt (B-W7-139.5)", async () => {
    const valid = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      sseMessageStop,
    ]);
    expect(valid.events.map((event) => event.event)).toContain("response.completed");
    expect(valid.events.map((event) => event.event)).not.toContain("response.failed");

    const corrupt = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: message_stop", sseMessageStop, "",
      "data: {broken",
    ]);
    const names = corrupt.events.map((event) => event.event);
    expect(names.filter((name) => name === "response.failed")).toHaveLength(1);
    expect(names).not.toContain("response.completed");
    expect(JSON.stringify(corrupt.events.find((event) => event.event === "response.failed")?.data)).toContain("(7 bytes)");
  });

  const corruptFrameData = ["[1,2]", "42", '"text"', "null", "true", "false", "-1", "0", "not json", "[truncated"];
  const corruptFrameFraming = [
    { label: "terminated", tail: ["", "event: message_stop", sseMessageStop, "", ""] },
    { label: "unterminated at EOF", tail: [] },
  ];

  for (const data of corruptFrameData) {
    for (const framing of corruptFrameFraming) {
      it(`fails the stream exactly once, never completing, on a ${framing.label} non-object data frame ${JSON.stringify(data)} (B-W7-139.5)`, async () => {
        const { text, events } = await bridgeStreamEvents([
          "event: message_start", sseMessageStart, "",
          "event: content_block_start", sseBlockStart, "",
          "event: content_block_delta", `data: ${data}`,
          ...framing.tail,
        ]);

        const names = events.map((event) => event.event);
        expect(names.filter((name) => name === "response.failed")).toHaveLength(1);
        expect(names).not.toContain("response.completed");
        const failed = events.find((event) => event.event === "response.failed")?.data.response as {
          status: string;
          error: { type: string; message: string };
        };
        expect(failed.status).toBe("failed");
        expect(failed.error.type).toBe("upstream_error");
        expect(failed.error.message).toBe(
          `Claude bridge stream carried a corrupt SSE data frame (${Buffer.byteLength(data)} bytes) that is not a JSON object. Retry the request; if it persists, check the upstream connection for truncation or proxy interference.`,
        );
        expect(text).not.toContain(`data: ${data}`);
      });
    }
  }

  // --- AzDO #2966: gateway bridge failure-path hardening ---

  const streamedToolCallStart =
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_partial","name":"shell_command","input":{}}}';
  const streamedToolCallDelta =
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cm' } })}`;

  const unfinishedToolCallFrames: Array<{ label: string; lines: string[] }> = [
    {
      label: "a corrupt frame while the call is still streaming",
      lines: [
        "event: message_start", sseMessageStart, "",
        "event: content_block_start", streamedToolCallStart, "",
        "event: content_block_delta", streamedToolCallDelta, "",
        "event: content_block_delta", "data: {broken", "",
        "event: message_stop", sseMessageStop, "",
        "",
      ],
    },
    {
      label: "the stream ending before the call stops",
      lines: [
        "event: message_start", sseMessageStart, "",
        "event: content_block_start", streamedToolCallStart, "",
        "event: content_block_delta", streamedToolCallDelta, "",
        "",
      ],
    },
  ];

  for (const { label, lines } of unfinishedToolCallFrames) {
    it(`omits the started-but-unfinished function_call item from the response.failed output when ${label}, so no incomplete call is executable (AzDO 2966)`, async () => {
      const { events } = await bridgeStreamEvents(lines);

      const failed = events.find((event) => event.event === "response.failed");
      expect(failed).toBeDefined();
      expect(failed?.data).toMatchObject({
        response: { status: "failed", error: { type: "upstream_error" } },
      });
      const output = (failed?.data.response as { output: Array<Record<string, unknown>> }).output;
      expect(output.find((item) => item.type === "function_call")).toBeUndefined();
    });
  }

  it("keeps a completed function_call item in the response.failed output (the AzDO 2966 guard)", async () => {
    const { events } = await bridgeStreamEvents(streamedToolUse("{}", ['{"cmd":"ls"}']).concat([
      "event: error",
      'data: {"type":"error","error":{"type":"overloaded_error","message":"late failure"}}',
      "",
      "",
    ]));

    const failed = events.find((event) => event.event === "response.failed");
    expect(failed).toBeDefined();
    const output = (failed?.data.response as { output: Array<Record<string, unknown>> }).output;
    expect(output.find((item) => item.type === "function_call")).toMatchObject({
      call_id: "toolu_1",
      name: "shell_command",
      arguments: '{"cmd":"ls"}',
    });
  });

  it("fails the stream when a tool call stops with arguments that are not a JSON object instead of completing a broken call (AzDO 2966)", async () => {
    const { text, events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", streamedToolCallStart, "",
      "event: content_block_delta", streamedToolCallDelta, "",
      "event: content_block_stop", 'data: {"type":"content_block_stop","index":0}', "",
      "event: message_stop", sseMessageStop, "",
      "",
    ]);

    const names = events.map((event) => event.event);
    expect(names.filter((name) => name === "response.failed")).toHaveLength(1);
    expect(names).not.toContain("response.completed");
    expect(names).not.toContain("response.function_call_arguments.done");
    expect(names).not.toContain("response.output_item.done");
    const failed = events.find((event) => event.event === "response.failed");
    expect(failed?.data).toMatchObject({
      response: { status: "failed", error: { type: "upstream_error" } },
    });
    expect(JSON.stringify(failed?.data)).toContain("not a valid JSON object");
    expect(JSON.stringify(failed?.data)).toContain("(4 bytes)");
    expect(JSON.stringify(failed?.data)).not.toContain('{"cm');
    expect(names.at(-1)).toBe("response.failed");
    expect(text).not.toContain("response.function_call_arguments.done");
  });

  it("cancels the upstream reader after a terminal stream failure instead of draining it (AzDO 2966)", async () => {
    let canceled: unknown;
    let pulls = 0;
    const encoder = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(encoder.encode(["event: message_start", sseMessageStart, "", ""].join("\n")));
        }
        if (pulls === 2) {
          controller.enqueue(encoder.encode([
            "event: content_block_start", streamedToolCallStart, "",
            "event: content_block_delta", "data: {broken", "", "",
          ].join("\n")));
        }
        // Never closes on its own: an upstream that stays open is what makes
        // cancellation observable. A bridge that only stops at exhaustion
        // would read here forever, so this test times out instead of passing.
      },
      cancel(reason) {
        canceled = reason;
      },
    });
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () =>
        new Response(upstream, { headers: { "content-type": "text/event-stream" } }))],
    });

    const response = await gateway.fetch(codexBridgeRequest({ input: "hi" }));
    expect(response.status).toBe(200);
    const text = await response.text();

    expect(text).toContain("response.failed");
    expect(text).not.toContain("response.completed");
    expect(canceled).toBeDefined();
    expect(pulls).toBeLessThanOrEqual(3);
  });

  it("fails the stream when the SSE frame buffer grows past the default cap instead of buffering without bound (AzDO 2966)", async () => {
    const oversized = `oversized-frame-marker-${"x".repeat(1024 * 1024 + 16)}`;
    const { text, events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      `data: ${oversized}`,
      "",
    ]);

    const names = events.map((event) => event.event);
    expect(names).not.toContain("response.completed");
    const failed = events.find((event) => event.event === "response.failed");
    expect(failed?.data).toMatchObject({
      response: { status: "failed", error: { type: "upstream_error" } },
    });
    expect(JSON.stringify(failed?.data)).toContain("exceeded 1048576 bytes");
    expect(text).not.toContain("oversized-frame-marker");
  });

  function bridgeRequest(body: Record<string, unknown>): Request {
    return new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "kyoli-claude/claude-sonnet-4-5", ...body }),
    });
  }

  function directBridgeContext(body: Record<string, unknown>): GatewayRequestContext {
    const bodyWithModel = { model: "kyoli-claude/claude-sonnet-4-5", ...body };
    return {
      request: bridgeRequest(bodyWithModel),
      route: "/backend-api/codex/responses",
      sessionKey: "test-session",
      body: bodyWithModel,
      model: "kyoli-claude/claude-sonnet-4-5",
    };
  }

  it("honors a smaller maxSseFrameBytes input, failing oversized frames and completing frames under it (AzDO 2966)", async () => {
    const oversized = `direct-cap-marker-${"y".repeat(2048)}`;
    const failedResponse = await handleCodexClaudeBridgeRequest({
      context: directBridgeContext({ input: "hi" }),
      provider: claudeBridgeProvider(async () =>
        new Response(["event: message_start", sseMessageStart, "", `data: ${oversized}`, ""].join("\n"),
          { headers: { "content-type": "text/event-stream" } })),
      limits: { maxSseFrameBytes: 1024 },
    });
    const failedText = await failedResponse.text();
    expect(failedText).toContain("exceeded 1024 bytes");
    expect(failedText).not.toContain("response.completed");
    expect(failedText).not.toContain("direct-cap-marker");

    const completedResponse = await handleCodexClaudeBridgeRequest({
      context: directBridgeContext({ input: "hi" }),
      provider: claudeBridgeProvider(async () =>
        sseResponse([
          "event: message_start", sseMessageStart, "",
          "event: content_block_start", sseBlockStart, "",
          "event: content_block_delta", 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"whole"}}', "",
          "event: message_stop", sseMessageStop, "", "",
        ])),
      limits: { maxSseFrameBytes: 1024 },
    });
    const completedText = await completedResponse.text();
    expect(completedText).toContain("response.completed");
    expect(completedText).not.toContain("response.failed");
  });

  it("honors a smaller maxEchoedIdentifierLength input when bounding an echoed call_id (AzDO 2966)", async () => {
    const response = await handleCodexClaudeBridgeRequest({
      context: directBridgeContext({
        input: [{
          type: "function_call",
          call_id: "c".repeat(100),
          name: "n".repeat(100),
          arguments: "{not json",
        }],
        stream: false,
      }),
      provider: claudeBridgeProvider(async () =>
        Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] })),
      limits: { maxEchoedIdentifierLength: 8 },
    });

    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error: { message: string } };
    expect(payload.error.message).toContain("cccccccc\u2026");
    expect(payload.error.message.length).toBeLessThan(300);
  });

  it("rejects invalid limits inputs with a TypeError before any provider call, naming the field (AzDO 2966)", async () => {
    let providerCalled = false;
    const provider = claudeBridgeProvider(async () => {
      providerCalled = true;
      return Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] });
    });

    for (const field of ["maxSseFrameBytes", "maxEchoedIdentifierLength"] as const) {
      for (const value of [0, -1, NaN, Infinity]) {
        try {
          await handleCodexClaudeBridgeRequest({
            context: directBridgeContext({ input: "hi" }),
            provider,
            limits: { [field]: value },
          });
          expect.unreachable(`limits ${field}=${String(value)} must be rejected`);
        } catch (error) {
          expect(error, `${field}=${String(value)}`).toBeInstanceOf(TypeError);
          expect((error as TypeError).message, `${field}=${String(value)}`).toContain(field);
        }
      }
    }
    expect(providerCalled).toBe(false);
  });

  it("honors a smaller maxEchoedIdentifierLength on the WebSocket bridge path (AzDO 2966)", async () => {
    const websocket = fakeWebSocket([
      {
        type: "text",
        data: JSON.stringify({
          type: "response.create",
          response: {
            model: "kyoli-claude/claude-sonnet-4-5",
            input: [{
              type: "function_call",
              call_id: "c".repeat(100),
              name: "n",
              arguments: "{not json",
            }],
            stream: false,
          },
        }),
      },
      { type: "close" },
    ]);
    await handleCodexClaudeBridgeWebSocket({
      context: {
        websocket,
        request: new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
          headers: { "x-codex-session-id": "ws-limits" },
        }),
        route: "/backend-api/codex/responses",
        sessionKey: "header:ws-limits",
      },
      provider: claudeBridgeProvider(async () =>
        Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] })),
      limits: { maxEchoedIdentifierLength: 4 },
    });

    expect(websocket.accepted).toBe(true);
    const sent = websocket.sentText.join("\n");
    expect(sent).toContain("invalid_request");
    expect(sent).toContain("cccc\u2026");
    expect(sent).not.toContain("c".repeat(100));
  });

  it("fails the stream when message_stop arrives while a tool call is still streaming instead of completing a {}-argument call (AzDO 2966)", async () => {
    const { events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", streamedToolCallStart, "",
      "event: content_block_delta", streamedToolCallDelta, "",
      "event: message_stop", sseMessageStop, "",
      "",
    ]);

    const names = events.map((event) => event.event);
    expect(names.filter((name) => name === "response.failed")).toHaveLength(1);
    expect(names).not.toContain("response.completed");
    const failed = events.find((event) => event.event === "response.failed");
    expect(failed?.data).toMatchObject({
      response: { status: "failed", error: { type: "upstream_error" } },
    });
    const output = (failed?.data.response as { output: Array<Record<string, unknown>> }).output;
    expect(output.find((item) => item.type === "function_call")).toBeUndefined();
  });

  it("fails the stream when a single terminated data frame exceeds the frame-size cap (AzDO 2966)", async () => {
    const oversized = `{"padding":"oversized-frame-marker-${"p".repeat(1024 * 1024 + 16)}"}`;
    const { text, events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      `data: ${oversized}`,
      "",
      "event: message_stop", sseMessageStop, "", "",
    ]);

    const names = events.map((event) => event.event);
    expect(names).not.toContain("response.completed");
    const failed = events.find((event) => event.event === "response.failed");
    expect(failed?.data).toMatchObject({
      response: { status: "failed", error: { type: "upstream_error" } },
    });
    expect(JSON.stringify(failed?.data)).toContain("exceeded 1048576 bytes");
    expect(text).not.toContain("oversized-frame-marker");
  });

  it("emits output_index 1 on every tool event of a tool_use block that follows a text block (the B-W7-139.6 producer guard)", async () => {
    const delta = (index: number, delta: Record<string, unknown>) => [
      "event: content_block_delta",
      `data: ${JSON.stringify({ type: "content_block_delta", index, delta })}`,
      "",
    ];
    const { events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", sseBlockStart, "",
      ...delta(0, { type: "text_delta", text: "thinking" }),
      "event: content_block_stop", 'data: {"type":"content_block_stop","index":0}', "",
      "event: content_block_start",
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_2","name":"shell_command","input":{}}}', "",
      ...delta(1, { type: "input_json_delta", partial_json: '{"cmd":"ls"}' }),
      "event: content_block_stop", 'data: {"type":"content_block_stop","index":1}', "",
      "event: message_stop", sseMessageStop, "",
      "",
    ]);

    const toolEvents = events.filter((event) =>
      ["response.output_item.added", "response.function_call_arguments.delta", "response.function_call_arguments.done", "response.output_item.done"]
        .includes(event.event) && (event.data.item as { type?: string } | undefined)?.type !== "message");
    expect(toolEvents.map((event) => event.event)).toEqual([
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
    ]);
    expect(toolEvents.map((event) => event.data.output_index)).toEqual([1, 1, 1, 1]);
    expect(events.map((event) => event.event)).toContain("response.completed");
  });

  it("forwards only frames with data over a Claude bridge WebSocket and skips frames of only empty data lines (B-W7-139.5)", async () => {
    const claude = claudeBridgeProvider(async () =>
      new Response(
        ["event: x", "data:", "data:", "", 'data: {"x":1}', "", "data: [DONE]", "", ""].join("\n"),
        { status: 500, headers: { "content-type": "text/event-stream" } },
      ));
    const gateway = createGateway({ accounts: new MemoryAccountStore(), providers: [claude] });
    const websocket = fakeWebSocket([
      { type: "text", data: JSON.stringify({ type: "response.create", response: { model: "kyoli-claude/claude-sonnet-4-5", input: "hi" } }) },
      { type: "close" },
    ]);

    await gateway.handleWebSocket(new Request("http://127.0.0.1:2021/backend-api/codex/responses"), websocket);

    expect(websocket.sentText).toEqual(['{"x":1}']);
  });

  it("never splits a surrogate pair when it bounds the echoed call_id (B-W7-139.6)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] }))],
    });

    const response = await gateway.fetch(codexBridgeRequest({
      input: [{ type: "function_call", call_id: `${"x".repeat(127)}\u{1F600}tail`, name: "shell_command", arguments: "{not json" }],
      stream: false,
    }));
    const message = ((await response.json()) as { error: { message: string } }).error.message;

    expect(message).toContain(`(call_id ${"x".repeat(127)}\u{1F600}\u2026, tool shell_command)`);
    expect(message.isWellFormed()).toBe(true);
  });

  it("fails the stream when the upstream ends inside an unterminated corrupt frame instead of completing (B-W7-139.5)", async () => {
    const { text, events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", sseBlockStart, "",
      "event: message_stop", sseMessageStop, "",
      "event: content_block_delta", "data: {broken",
    ]);

    const names = events.map((event) => event.event);
    expect(names.filter((name) => name === "response.failed")).toHaveLength(1);
    expect(names).not.toContain("response.completed");
    expect(JSON.stringify(events.find((event) => event.event === "response.failed")?.data)).toContain("corrupt SSE data frame (7 bytes)");
    expect(text).not.toContain("{broken");
  });

  it("still completes when the upstream ends with a comment-only or whitespace tail (the B-W7-139.5 guard)", async () => {
    for (const tail of [": trailing comment", "   "]) {
      const { events } = await bridgeStreamEvents([
        "event: message_start", sseMessageStart, "",
        "event: content_block_start", sseBlockStart, "",
        "event: message_stop", sseMessageStop, "",
        tail,
      ]);
      const names = events.map((event) => event.event);
      expect(names, JSON.stringify(tail)).toContain("response.completed");
      expect(names, JSON.stringify(tail)).not.toContain("response.failed");
    }
  });

  it("processes a valid final data frame that the upstream left unterminated at EOF (B-W7-139.5)", async () => {
    const { events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", sseBlockStart, "",
      "event: message_stop", sseMessageStop,
    ]);

    const names = events.map((event) => event.event);
    expect(names).toContain("response.completed");
    expect(names).not.toContain("response.failed");
  });

  it("treats a frame of only empty data lines as absent and keeps CRLF [DONE] frames accepted (the B-W7-139.5 guard)", async () => {
    const empty = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: ping", "data:", "data:", "",
      "event: message_stop", sseMessageStop, "",
      "",
    ]);
    expect(empty.events.map((event) => event.event)).toContain("response.completed");
    expect(empty.events.map((event) => event.event)).not.toContain("response.failed");

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () =>
        new Response(
          ["event: message_start", sseMessageStart, "", "event: message_stop", sseMessageStop, "", "data: [DONE]", "", ""].join("\r\n"),
          { headers: { "content-type": "text/event-stream" } },
        ))],
    });
    const names = parseSseEvents(await (await gateway.fetch(codexBridgeRequest({ input: "hi" }))).text()).map((event) => event.event);
    expect(names).toContain("response.completed");
    expect(names).not.toContain("response.failed");
  });

  it("keeps the partial output already streamed in the response.failed payload of a corrupt frame (B-W7-139.5; unfinished tool items in that payload are tracked as AzDO 2966)", async () => {
    const { events } = await bridgeStreamEvents([
      "event: message_start", sseMessageStart, "",
      "event: content_block_start", sseBlockStart, "",
      "event: content_block_delta", 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}', "",
      "event: content_block_delta", "data: {broken", "",
      "",
    ]);

    const failed = events.find((event) => event.event === "response.failed")?.data.response as {
      output_text: string;
      output: Array<{ type: string; content: Array<{ text: string }> }>;
    };
    expect(failed.output_text).toBe("partial");
    expect(failed.output[0]).toMatchObject({ type: "message", content: [{ text: "partial" }] });
  });

  const toolCallItem = (extra: Record<string, unknown>): Record<string, unknown> => ({
    type: "function_call",
    arguments: '{"cmd":"ls"}',
    ...extra,
  });

  async function upstreamToolUse(item: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    let seen: Record<string, unknown> | undefined;
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async (context) => {
        const messages = (context.body as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages;
        seen = messages.flatMap((message) => message.content).find((block) => block.type === "tool_use");
        return Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] });
      })],
    });
    const response = await gateway.fetch(codexBridgeRequest({ input: [item], stream: false }));
    expect(response.status).toBe(200);
    return seen;
  }

  it("sends the supplied call_id and tool name upstream as the tool_use id and name (the B-W7-139.6 guard)", async () => {
    await expect(upstreamToolUse(toolCallItem({ call_id: "call_abc", name: "shell_command" }))).resolves.toMatchObject({
      id: "call_abc",
      name: "shell_command",
      input: { cmd: "ls" },
    });
  });

  it("prefers call_id over id, falls back to id, then to a generated call_ id, and defaults the tool name (the B-W7-139.6 guard)", async () => {
    await expect(upstreamToolUse(toolCallItem({ call_id: "call_primary", id: "item_secondary", name: "t" }))).resolves.toMatchObject({
      id: "call_primary",
    });
    await expect(upstreamToolUse(toolCallItem({ id: "item_only", name: "t" }))).resolves.toMatchObject({ id: "item_only" });
    const generated = await upstreamToolUse(toolCallItem({ name: "t" }));
    expect(generated?.id).toMatch(/^call_[0-9a-f-]{36}$/);
    await expect(upstreamToolUse(toolCallItem({ call_id: "call_noname" }))).resolves.toMatchObject({ name: "tool" });
  });

  it("names call_id, not id, in the 400 message when a bad-arguments item carries both (B-W7-139.6)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] }))],
    });

    const response = await gateway.fetch(codexBridgeRequest({
      input: [{ type: "function_call", call_id: "call_primary", id: "item_secondary", name: "t", arguments: "{not json" }],
      stream: false,
    }));
    const message = ((await response.json()) as { error: { message: string } }).error.message;

    expect(response.status).toBe(400);
    expect(message).toContain("(call_id call_primary, tool t)");
    expect(message).not.toContain("item_secondary");
  });

  const identifierBoundaryCases = [
    { length: 127, truncated: false },
    { length: 128, truncated: false },
    { length: 129, truncated: true },
  ];

  for (const boundary of identifierBoundaryCases) {
    it(`${boundary.truncated ? "truncates" : "keeps whole"} a ${boundary.length}-character call_id and tool name in the 400 message (B-W7-139.6)`, async () => {
      const gateway = createGateway({
        accounts: new MemoryAccountStore(),
        providers: [claudeBridgeProvider(async () => Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] }))],
      });
      const callId = Array.from({ length: boundary.length }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");
      const name = Array.from({ length: boundary.length }, (_, index) => String.fromCharCode(65 + (index % 26))).join("");

      const response = await gateway.fetch(codexBridgeRequest({
        input: [{ type: "function_call", call_id: callId, name, arguments: "{not json" }],
        stream: false,
      }));
      const message = ((await response.json()) as { error: { message: string } }).error.message;

      const shownCallId = boundary.truncated ? `${callId.slice(0, 128)}\u2026` : callId;
      const shownName = boundary.truncated ? `${name.slice(0, 128)}\u2026` : name;
      expect(message).toContain(`(call_id ${shownCallId}, tool ${shownName})`);
    });
  }

  it("counts the identifier bound in code points: 128 astral characters stay whole and 129 are cut (B-W7-139.6)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] }))],
    });
    const messageFor = async (callId: string): Promise<string> => {
      const response = await gateway.fetch(codexBridgeRequest({
        input: [{ type: "function_call", call_id: callId, name: "t", arguments: "{not json" }],
        stream: false,
      }));
      return ((await response.json()) as { error: { message: string } }).error.message;
    };

    expect(await messageFor("\u{1F600}".repeat(128))).toContain(`(call_id ${"\u{1F600}".repeat(128)}, tool t)`);
    expect(await messageFor("\u{1F600}".repeat(129))).toContain(`(call_id ${"\u{1F600}".repeat(128)}\u2026, tool t)`);
  });

  it("generates a distinct call_ id for every function_call item that carries neither call_id nor id (the B-W7-139.6 guard)", async () => {
    const first = await upstreamToolUse(toolCallItem({ name: "t" }));
    const second = await upstreamToolUse(toolCallItem({ name: "t" }));

    expect(first?.id).toMatch(/^call_/);
    expect(second?.id).toMatch(/^call_/);
    expect(first?.id).not.toBe(second?.id);
  });

  it("rejects a null arguments value with a typed 400 instead of treating it as no arguments (B-W7-139.6)", async () => {
    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [claudeBridgeProvider(async () => Response.json({ id: "msg_x", model: "claude-sonnet-4-5", content: [] }))],
    });

    const response = await gateway.fetch(codexBridgeRequest({
      input: [{ type: "function_call", call_id: "call_null", name: "shell_command", arguments: null }],
      stream: false,
    }));

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("(call_id call_null, tool shell_command)");
  });

  it("routes native Codex WebSocket upgrades to the Codex adapter", async () => {
    let seenContext: GatewayWebSocketContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/backend-api/codex/responses"],
      models: [],
      handleWebSocket: async (context) => {
        seenContext = context;
        await context.websocket.accept();
        await context.websocket.close();
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const websocket = fakeWebSocket();
    await gateway.handleWebSocket(
      new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
        headers: { "x-codex-session-id": "codex-ws-thread" },
      }),
      websocket,
    );

    expect(websocket.accepted).toBe(true);
    expect(seenContext?.route).toBe("/backend-api/codex/responses");
    expect(seenContext?.sessionKey).toBe("header:codex-ws-thread");
  });

  it("routes v1 Responses WebSocket upgrades to the Codex adapter", async () => {
    let seenContext: GatewayWebSocketContext | undefined;
    const codex = fakeProvider({
      id: "codex",
      routes: ["/v1/responses"],
      models: [],
      handleWebSocket: async (context) => {
        seenContext = context;
        await context.websocket.accept();
        await context.websocket.close();
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
    });

    const websocket = fakeWebSocket();
    await gateway.handleWebSocket(
      new Request("http://127.0.0.1:2021/v1/responses", {
        headers: { "x-codex-session-id": "v1-ws-thread" },
      }),
      websocket,
    );

    expect(websocket.accepted).toBe(true);
    expect(seenContext?.route).toBe("/v1/responses");
    expect(seenContext?.sessionKey).toBe("header:v1-ws-thread");
  });

  it("rejects provider requests when local concurrency is saturated", async () => {
    let releaseFirstRequest: (() => void) | undefined;
    const firstRequestStarted = deferred<void>();
    const codex = fakeProvider({
      id: "codex",
      routes: ["/v1/responses"],
      models: [],
      handle: async () => {
        firstRequestStarted.resolve();
        await new Promise<void>((resolve) => {
          releaseFirstRequest = resolve;
        });
        return Response.json({ ok: true });
      },
    });

    const gateway = createGateway({
      accounts: new MemoryAccountStore(),
      providers: [codex],
      maxConcurrentRequests: 1,
    });

    const first = gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-5.3-codex", input: "hold" }),
      }),
    );
    await firstRequestStarted.promise;

    const second = await gateway.fetch(
      new Request("http://127.0.0.1:2021/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-5.3-codex", input: "reject" }),
      }),
    );

    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("1");
    await expect(second.json()).resolves.toMatchObject({
      error: {
        type: "local_overload",
        retryable: true,
      },
    });

    releaseFirstRequest?.();
    await expect(first).resolves.toMatchObject({ status: 200 });
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return address.port;
}

// Creates a file this process cannot read (mode 0o000). The precondition
// fails loudly instead of skipping: a process that is not denied (root, or a
// filesystem without POSIX modes) would turn the EACCES rows into false
// greens.
async function createUnreadableFile(path: string): Promise<void> {
  if (process.getuid?.() === 0) {
    throw new Error(
      "The EACCES dashboard asset rows cannot run as root (root reads mode-0o000 files); run the gateway tests as an unprivileged user.",
    );
  }
  await writeFile(path, "unreadable", "utf8");
  await chmod(path, 0o000);
  const denied = await readFile(path).then(
    () => undefined,
    (error: NodeJS.ErrnoException) => error.code,
  );
  if (denied !== "EACCES") {
    throw new Error(`Expected EACCES reading ${path} after chmod 0o000, got ${denied ?? "a successful read"}; the EACCES rows are invalid on this filesystem.`);
  }
}

async function createDashboardFixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kyoli-dashboard-"));
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><title>Kyoli Dashboard</title><div id="root"></div>',
    "utf8",
  );
  await writeFile(join(dir, "assets", "app.js"), "console.log('dashboard');", "utf8");
  return dir;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
} {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function claudeBridgeProvider(handle: (context: GatewayRequestContext) => Promise<Response>): ProviderAdapter {
  return fakeProvider({
    id: "claude-code",
    routes: ["/v1/messages"],
    models: [
      {
        id: "anthropic/claude-sonnet-4-5",
        provider: "claude-code",
        upstreamId: "claude-sonnet-4-5",
        capabilities: ["messages", "streaming", "claude-code"],
        aliases: ["claude-code/claude-sonnet-4-5"],
      },
    ],
    handle,
  });
}

function codexBridgeRequest(body: Record<string, unknown>): Request {
  return new Request("http://127.0.0.1:2021/backend-api/codex/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "kyoli-claude/claude-sonnet-4-5", ...body }),
  });
}

function sseResponse(lines: string[]): Response {
  return new Response(lines.join("\n"), { headers: { "content-type": "text/event-stream" } });
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSseEvents(text: string): SseEvent[] {
  return text
    .split("\n\n")
    .filter((frame) => frame.trim().length > 0)
    .map((frame) => {
      const lines = frame.split("\n");
      const event = lines.find((line) => line.startsWith("event: "))?.slice("event: ".length);
      const data = lines.find((line) => line.startsWith("data: "))?.slice("data: ".length);
      if (event === undefined || data === undefined) throw new Error(`unparseable SSE frame in test output: ${frame}`);
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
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

function fakeWebSocket(messages: GatewayWebSocketMessage[] = []) {
  return {
    accepted: false,
    sentText: [] as string[],
    sentBinary: [] as Uint8Array[],
    async accept() {
      this.accepted = true;
    },
    async receive() {
      return messages.shift() ?? { type: "close" as const };
    },
    async sendText(data: string) {
      this.sentText.push(data);
      return undefined;
    },
    async sendBinary(data: Uint8Array) {
      this.sentBinary.push(data);
      return undefined;
    },
    async close() {
      return undefined;
    },
  };
}
