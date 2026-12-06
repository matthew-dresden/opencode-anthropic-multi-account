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
import { createGateway, serveGateway } from "../src";

describe("gateway routing", () => {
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
