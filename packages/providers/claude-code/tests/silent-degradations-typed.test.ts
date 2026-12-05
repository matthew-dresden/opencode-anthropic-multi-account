import { mkdir, access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialUnavailableError, MemoryAccountStore, StickyAccountPool, type GatewayRequestContext } from "@kyoli-gam/core";
import { refreshClaudeCodeAccountMetadata, refreshClaudeCodeOAuthToken } from "../src/oauth";
import {
  detectClaudeCodeOAuthConfig,
  resetClaudeCodeOAuthConfigForTest,
} from "../src/oauth-config";
import {
  FALLBACK_CLAUDE_CODE_BASE_MODELS,
  _resetClaudeCodeModelCatalogForTest,
  createClaudeCodeModelCatalog,
  type ClaudeCodeModelCatalogOptions,
} from "../src/model-catalog";
import {
  loadTemplate,
  refreshLiveFingerprintAsync,
  setFingerprintCaptureTestOverridesForTest,
} from "../src/fingerprint-capture";
import {
  createClaudeCodeProvider,
  getClaudeCodeTemplateMetadata,
  loadClaudeCodeIdentity,
  resetClaudeCodeIdentityForTest,
  setClaudeCodeIdentityHomeForTest,
} from "../src";

const tempDirs: string[] = [];

afterEach(async () => {
  setFingerprintCaptureTestOverridesForTest(null);
  delete process.env.KYOLI_CLAUDE_CODE_PATH;
  delete process.env.KYOLI_CLAUDE_OAUTH_CLIENT_ID;
  delete process.env.KYOLI_CLAUDE_OAUTH_AUTHORIZE_URL;
  delete process.env.KYOLI_CLAUDE_OAUTH_TOKEN_URL;
  delete process.env.KYOLI_CLAUDE_OAUTH_SCOPES;
  delete process.env.KYOLI_CLAUDE_API_BASE_URL;
  resetClaudeCodeOAuthConfigForTest();
  resetClaudeCodeIdentityForTest();
  setClaudeCodeIdentityHomeForTest(null);
  _resetClaudeCodeModelCatalogForTest();
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

describe("B-W7-44: profile/usage fetch failures surface typed - undefined fields are no longer indistinguishable from success", () => {
  it("a failed profile fetch reports a typed profile error while the usage result still lands", async () => {
    const metadata = await refreshClaudeCodeAccountMetadata("canary-bw744", {
      fetch: async (input) => {
        if (String(input).includes("/api/oauth/profile")) {
          return new Response("profile endpoint exploded", { status: 503 });
        }
        return Response.json({ five_hour: { utilization: 12, resets_at: null } });
      },
    });

    expect(metadata.profileError).toBeDefined();
    expect(metadata.profileError?.source).toBe("profile");
    expect(metadata.profileError?.message).toContain("503");
    expect(metadata.email).toBeUndefined();
    expect(metadata.planTier).toBeUndefined();
    expect(metadata.usageError).toBeUndefined();
    expect(metadata.cachedUsage?.five_hour?.utilization).toBe(12);
    expect(metadata.cachedUsageAt).toBeDefined();
  });

  it("a failed usage fetch reports a typed usage error while the profile result still lands", async () => {
    const metadata = await refreshClaudeCodeAccountMetadata("canary-bw744", {
      fetch: async (input) => {
        if (String(input).includes("/api/oauth/usage")) {
          throw new Error("usage endpoint refused the connection");
        }
        return Response.json({
          account: { email: "user-bw744@example.com", has_claude_max: true },
        });
      },
    });

    expect(metadata.usageError).toBeDefined();
    expect(metadata.usageError?.source).toBe("usage");
    expect(metadata.usageError?.message).toContain("usage endpoint refused the connection");
    expect(metadata.cachedUsage).toBeUndefined();
    expect(metadata.cachedUsageAt).toBeUndefined();
    expect(metadata.email).toBe("user-bw744@example.com");
    expect(metadata.planTier).toBe("max");
    expect(metadata.profileError).toBeUndefined();
  });

  it("a full success carries neither error (the typed distinguishability works both ways)", async () => {
    const metadata = await refreshClaudeCodeAccountMetadata("canary-bw744", {
      fetch: async (input) => {
        if (String(input).includes("/api/oauth/profile")) {
          return Response.json({
            account: { email: "user-bw744@example.com", has_claude_pro: true },
          });
        }
        return Response.json({ five_hour: { utilization: 12, resets_at: null } });
      },
    });

    expect(metadata.profileError).toBeUndefined();
    expect(metadata.usageError).toBeUndefined();
    expect(metadata.email).toBe("user-bw744@example.com");
    expect(metadata.planTier).toBe("pro");
    expect(metadata.cachedUsage?.five_hour?.utilization).toBe(12);
    expect(metadata.cachedUsageAt).toBeDefined();
  });
});

describe("B-W7-45: a claude binary read/hash failure fails typed - the bundled fallback is never silently swapped in", () => {
  it("an unreadable claude binary fails detection typed, naming the path, the cause class, and the remediation", async () => {
    const dir = await makeTempDir("bw745-eisdir");
    // A directory passes the availability probe (existsSync) but cannot be
    // read as a file, so the hash step fails with EISDIR.
    process.env.KYOLI_CLAUDE_CODE_PATH = dir;
    resetClaudeCodeOAuthConfigForTest();

    const error = await detectClaudeCodeOAuthConfig().then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error).toBeInstanceOf(Error);
    expect(error?.name).toBe("ClaudeCodeOAuthConfigReadError");
    expect(error?.message).toContain(dir);
    expect(error?.message).toMatch(/read or hash/i);
    expect((error as { cause?: unknown }).cause).toBeDefined();
  });

  it("a readable binary that scans to nothing still lands the bundled fallback (the availability posture is unchanged)", async () => {
    const dir = await makeTempDir("bw745-scan");
    const fake = join(dir, "claude");
    await writeFile(fake, "#!/bin/sh\necho not a real claude binary\n", "utf-8");
    process.env.KYOLI_CLAUDE_CODE_PATH = fake;
    resetClaudeCodeOAuthConfigForTest();

    const config = await detectClaudeCodeOAuthConfig();
    expect(config.source).toBe("fallback");
  });
});

describe("B-W7-46: the model-catalog outer catch preserves the inner result or fails loud", () => {
  function catalogOptions(
    overrides: Partial<ClaudeCodeModelCatalogOptions> = {},
  ): ClaudeCodeModelCatalogOptions {
    return {
      baseUrl: "https://api.anthropic.com",
      fetchImpl: fetch,
      selectCredential: async () => undefined,
      ...overrides,
    };
  }

  it("a selectCredential failure that is not a credential rotation rejects typed instead of serving the fallback catalog", async () => {
    const catalog = createClaudeCodeModelCatalog(catalogOptions({
      selectCredential: async () => {
        throw new Error("credential store is corrupted");
      },
    }));

    await expect(catalog.listModels()).rejects.toThrow(/credential store is corrupted/);
  });

  it("a network-level fetch failure rejects typed instead of serving the fallback catalog", async () => {
    const catalog = createClaudeCodeModelCatalog(catalogOptions({
      selectCredential: async () => ({ value: "canary-1a2b3c4d", accountId: "account-bw746" }),
      fetchImpl: (async () => {
        throw new Error("ECONNRESET mid-flight");
      }) as typeof fetch,
    }));

    await expect(catalog.listModels()).rejects.toThrow(/ECONNRESET mid-flight/);
  });

  it("CredentialUnavailableError still feeds the next-account retry (the inner loop's preserved semantics)", async () => {
    const exclusionsSeen: string[][] = [];
    let calls = 0;
    const catalog = createClaudeCodeModelCatalog(catalogOptions({
      selectCredential: async (excludeAccountIds) => {
        exclusionsSeen.push([...excludeAccountIds]);
        calls += 1;
        if (calls === 1) {
          throw new CredentialUnavailableError("account-bw746-a is paused", "account-bw746-a");
        }
        return { value: "canary-1a2b3c4d", accountId: "account-bw746-b" };
      },
      fetchImpl: (async () =>
        Response.json({ data: [{ id: "claude-sonnet-4-6-20260115" }] })) as typeof fetch,
    }));

    const models = await catalog.listModels();
    expect(models.map((model) => model.upstreamId)).toContain("claude-sonnet-4-6-20260115");
    expect(exclusionsSeen[1]).toContain("account-bw746-a");
  });

  it("preserved empty results still serve the verified fallback catalog (the benign posture is unchanged)", async () => {
    const catalog = createClaudeCodeModelCatalog(catalogOptions());
    const models = await catalog.listModels();
    expect(models.length).toBeGreaterThan(0);
  });

  it("a 5xx catalog response collapses to an empty live list and still lands the fallback catalog (the 5xx path is pinned)", async () => {
    let fetchCalls = 0;
    const catalog = createClaudeCodeModelCatalog(catalogOptions({
      selectCredential: async () => ({ value: "canary-1a2b3c4d", accountId: "account-bw746" }),
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response("bad gateway", { status: 502 });
      }) as typeof fetch,
    }));

    const models = await catalog.listModels();

    // The 502 response body never becomes live data: the served list is
    // the verified fallback catalog. The non-401/403 status is a preserved
    // benign result, so it does not feed the credential-rotation retry
    // loop - one fetch, one collapse, fallback swap fired.
    expect(fetchCalls).toBe(1);
    const upstreamIds = models.map((model) => model.upstreamId);
    expect(upstreamIds.length).toBeGreaterThan(0);
    for (const entry of FALLBACK_CLAUDE_CODE_BASE_MODELS) {
      expect(upstreamIds).toContain(entry.id);
    }
  });

  it("a 5xx catalog response announces the fallback swap on the error channel naming the status (the swap is NOT silent)", async () => {
    function joinedErrors(spy: { mock: { calls: Array<Array<unknown>> } }): string {
      return spy.mock.calls.map((call) => call.map((part) => String(part)).join(" ")).join("\n");
    }

    let fetchCalls = 0;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const catalog = createClaudeCodeModelCatalog(catalogOptions({
      selectCredential: async () => ({ value: "canary-1a2b3c4d", accountId: "account-bw746" }),
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response("bad gateway", { status: 502 });
      }) as typeof fetch,
    }));

    const models = await catalog.listModels();
    const logged = joinedErrors(errorSpy);
    errorSpy.mockRestore();

    // The fallback swap itself is unchanged (pinned by the sibling test
    // above): one fetch, one collapse, the verified fallback catalog served.
    expect(fetchCalls).toBe(1);
    const upstreamIds = models.map((model) => model.upstreamId);
    for (const entry of FALLBACK_CLAUDE_CODE_BASE_MODELS) {
      expect(upstreamIds).toContain(entry.id);
    }

    // B-W7-153: what changes is the silence - the error channel names the
    // upstream status and the fallback consequence, the B-W7-82 sibling.
    expect(logged).toContain("[provider-claude-code]");
    expect(logged).toContain("502");
    expect(logged).toContain("fallback catalog");
  });

  it("a healthy 200 catalog response emits no announce (the error channel stays quiet on success)", async () => {
    function joinedErrors(spy: { mock: { calls: Array<Array<unknown>> } }): string {
      return spy.mock.calls.map((call) => call.map((part) => String(part)).join(" ")).join("\n");
    }

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const catalog = createClaudeCodeModelCatalog(catalogOptions({
      selectCredential: async () => ({ value: "canary-1a2b3c4d", accountId: "account-bw746" }),
      fetchImpl: (async () =>
        Response.json({ data: [{ id: "claude-sonnet-4-6-20260115" }] })) as typeof fetch,
    }));

    const models = await catalog.listModels();
    const logged = joinedErrors(errorSpy);
    errorSpy.mockRestore();

    expect(models.map((model) => model.upstreamId)).toContain("claude-sonnet-4-6-20260115");
    expect(logged).toBe("");
  });
});

describe("B-W7-47: a live capture that drifted from the bundled identity fails loud - the drift evidence is never discarded as null", () => {
  function createCapturedRequestBody(
    overrides: { identity?: string; tools?: unknown } = {},
  ): Record<string, unknown> {
    const bundled = loadTemplate();
    return {
      system: [
        `x-anthropic-billing-header: cc_version=${bundled.cc_version ?? "0.0.0"}.abc; cch=00000;`,
        overrides.identity ?? bundled.agent_identity,
        bundled.system_prompt,
      ],
      tools: overrides.tools ?? bundled.tools,
    };
  }

  function captureHeaders(): Record<string, string> {
    const bundled = loadTemplate();
    return {
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "user-agent": `claude-code/${bundled.cc_version ?? "0.0.0"}`,
      "x-app": "cli",
    };
  }

  async function captureInto(configDir: string, body: Record<string, unknown>): Promise<void> {
    setFingerprintCaptureTestOverridesForTest({
      getConfigDir: () => configDir,
      findClaudeBinary: () => "/mock/claude",
      runClaudeCapture: async ({ baseUrl }) => {
        const response = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: captureHeaders(),
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(200);
      },
    });
  }

  it("a captured agent identity that differs from the bundled fingerprint rejects typed naming the drift", async () => {
    const dir = await makeTempDir("bw747-identity");
    await captureInto(
      dir,
      createCapturedRequestBody({ identity: "You are Claude Code, a drifted CLI." }),
    );

    await expect(refreshLiveFingerprintAsync({ force: true, timeoutMs: 5_000 })).rejects.toThrow(
      /drifted from the bundled fingerprint identity.*agent identity/s,
    );
  });

  it("a captured tool set that differs from the bundled fingerprint rejects typed naming the drift", async () => {
    const dir = await makeTempDir("bw747-tools");
    await captureInto(
      dir,
      createCapturedRequestBody({ tools: [{ name: "TotallyNewTool", description: "drifted" }] }),
    );

    await expect(refreshLiveFingerprintAsync({ force: true, timeoutMs: 5_000 })).rejects.toThrow(
      /drifted from the bundled fingerprint identity.*tool set/s,
    );
  });

  it("a matching live capture still writes the live cache and returns the template (the happy path is unchanged)", async () => {
    const dir = await makeTempDir("bw747-match");
    await captureInto(dir, createCapturedRequestBody());

    const template = await refreshLiveFingerprintAsync({ force: true, timeoutMs: 5_000 });
    expect(template?._source).toBe("live");
    await expect(access(join(dir, "fingerprint-cache.json"))).resolves.toBeUndefined();
  });
});

describe("B-W7-94: a set-but-invalid oauth config env override fails typed - it is never silently dropped", () => {
  it("an invalid client id override rejects typed naming the variable and the remediation", async () => {
    process.env.KYOLI_CLAUDE_OAUTH_CLIENT_ID = "not-a-uuid";

    const error = await detectClaudeCodeOAuthConfig().then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error).toBeInstanceOf(Error);
    expect(error?.name).toBe("ClaudeCodeOAuthConfigOverrideError");
    expect(error?.message).toContain("KYOLI_CLAUDE_OAUTH_CLIENT_ID");
    expect(error?.message).toMatch(/invalid/i);
    expect(error?.message).toMatch(/unset|fix/i);
  });

  it("an invalid authorize URL override rejects typed naming the variable", async () => {
    process.env.KYOLI_CLAUDE_OAUTH_AUTHORIZE_URL = "not a url at all";

    const error = await detectClaudeCodeOAuthConfig().then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error?.name).toBe("ClaudeCodeOAuthConfigOverrideError");
    expect(error?.message).toContain("KYOLI_CLAUDE_OAUTH_AUTHORIZE_URL");
  });

  it("unset or valid overrides keep the detection posture unchanged", async () => {
    const config = await detectClaudeCodeOAuthConfig();
    // This machine may have a real claude binary (cached/detected source);
    // the invariant is: no override applied, no failure, a usable config.
    expect(["fallback", "cached", "detected"]).toContain(config.source);
  });
});

describe("B-W7-99: a corrupt claude identity file fails typed - the device identity is never per-restart random", () => {
  it("a corrupt ~/.claude.json rejects typed naming the path instead of yielding an empty identity", async () => {
    const home = await makeTempDir("bw799-corrupt");
    await writeFile(join(home, ".claude.json"), "{ this is not json", "utf-8");
    setClaudeCodeIdentityHomeForTest(home);
    resetClaudeCodeIdentityForTest();

    let caught: Error | undefined;
    try {
      loadClaudeCodeIdentity();
      caught = new Error("unexpectedly resolved an identity");
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    } finally {
      resetClaudeCodeIdentityForTest();
    }

    expect(caught?.name).toBe("ClaudeCodeIdentityReadError");
    expect(caught?.message).toContain(join(home, ".claude.json"));
    expect(caught?.message).toMatch(/identity|parse|read/i);
  });

  it("a corrupt primary with a readable backup still resolves the backup identity", async () => {
    const home = await makeTempDir("bw799-backup");
    await writeFile(join(home, ".claude.json"), "{ corrupt", "utf-8");
    const backupDir = join(home, ".claude", "backups");
    await mkdir(backupDir, { recursive: true });
    await writeFile(
      join(backupDir, ".claude.json.backup.2"),
      JSON.stringify({ userID: "user-bw799" }),
      "utf-8",
    );
    setClaudeCodeIdentityHomeForTest(home);
    resetClaudeCodeIdentityForTest();

    const identity = loadClaudeCodeIdentity();
    expect(identity.deviceId).toBe("user-bw799");
  });

  it("a home with no identity files at all stays benign (fresh machine, no corruption)", async () => {
    const home = await makeTempDir("bw799-empty");
    setClaudeCodeIdentityHomeForTest(home);
    resetClaudeCodeIdentityForTest();

    expect(loadClaudeCodeIdentity()).toEqual({});
  });

  it("a corrupt identity file's parse cause is class + position only - no content window rides onto the error", async () => {
    const home = await makeTempDir("bw799-content-window");
    // The canary sits adjacent to the corruption: V8's raw SyntaxError
    // message embeds a window of the file content verbatim (the
    // Unexpected-token error class quotes the surrounding snippet), and
    // identity files carry credential material.
    await writeFile(
      join(home, ".claude.json"),
      '{ "userID": canary-device-1a2b3c4d }',
      "utf-8",
    );
    setClaudeCodeIdentityHomeForTest(home);
    resetClaudeCodeIdentityForTest();

    let caught: Error | undefined;
    try {
      loadClaudeCodeIdentity();
      caught = new Error("unexpectedly resolved an identity");
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    } finally {
      resetClaudeCodeIdentityForTest();
    }

    expect(caught?.name).toBe("ClaudeCodeIdentityReadError");
    expect(caught?.message).not.toContain("canary-device-1a2b3c4d");
    const failures = (caught as unknown as {
      failures?: Array<{ path: string; message: string }>;
    })?.failures;
    expect(failures).toHaveLength(1);
    expect(failures?.[0]?.message).not.toContain("canary-device-1a2b3c4d");
    expect(failures?.[0]?.message).toMatch(/JSON parse failed/);
    expect(failures?.[0]?.path).toBe(join(home, ".claude.json"));
  });

  it("a provider request with a corrupt identity file rejects typed instead of shipping a random device id", async () => {
    const home = await makeTempDir("bw799-provider");
    await writeFile(join(home, ".claude.json"), "{ corrupt", "utf-8");
    setClaudeCodeIdentityHomeForTest(home);
    resetClaudeCodeIdentityForTest();

    const store = new MemoryAccountStore();
    await store.create({
      provider: "claude-code",
      kind: "oauth",
      credentials: {
        accessToken: "canary-bw799-access",
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: "canary-bw799-refresh",
      },
    });
    const provider = createClaudeCodeProvider({
      accounts: new StickyAccountPool(store),
      baseUrl: "https://example.test",
      allowLiveMessages: true,
      usageRefresh: async () => ({ cachedUsageAt: Date.now() }),
      fetch: async () => new Response(JSON.stringify({ id: "msg_ok", type: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });

    const request: GatewayRequestContext = {
      request: new Request("http://127.0.0.1:2021/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-code/claude-sonnet-4-5",
          max_tokens: 64,
          messages: [{ role: "user", content: "canary bw799" }],
        }),
      }),
      route: "/v1/messages",
      sessionKey: "session-bw799",
      body: {
        model: "claude-code/claude-sonnet-4-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "canary bw799" }],
      },
      model: "claude-code/claude-sonnet-4-5",
    };
    const outcome = await provider.handleRequest(request).then(
      (response) => `resolved with status ${response.status}`,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).name).toBe("ClaudeCodeIdentityReadError");
  });
});

describe("B-W7-135/118-duplicate: the oauth config cache failures surface typed - the fallback picks stay, the silence goes", () => {
  function joinedErrors(spy: { mock: { calls: Array<Array<unknown>> } }): string {
    return spy.mock.calls.map((call) => call.map((part) => String(part)).join(" ")).join("\n");
  }

  async function writeScannableClaudeBinary(dir: string, name: string): Promise<string> {
    const fake = join(dir, name);
    await writeFile(
      fake,
      'const CLIENT_ID: "9d1c250a-e61b-44d9-88ed-5944d1962f5e";\n',
      "utf-8",
    );
    return fake;
  }

  function restoreCachePathEnv(previous: string | undefined): void {
    if (previous === undefined) {
      delete process.env.KYOLI_CLAUDE_OAUTH_CONFIG_CACHE;
    } else {
      process.env.KYOLI_CLAUDE_OAUTH_CONFIG_CACHE = previous;
    }
  }

  it("a cache read failure names the cache path and the cause on the error channel, and detection still lands the scanned config", async () => {
    const dir = await makeTempDir("bw7-cache-read");
    const fake = await writeScannableClaudeBinary(dir, "claude");
    // A directory at the cache path: the cache read fails EISDIR (not the
    // benign no-cache-yet ENOENT, which stays a clean miss).
    const cachePath = join(dir, "unreadable-cache");
    await mkdir(cachePath);
    process.env.KYOLI_CLAUDE_CODE_PATH = fake;
    const previousCachePath = process.env.KYOLI_CLAUDE_OAUTH_CONFIG_CACHE;
    process.env.KYOLI_CLAUDE_OAUTH_CONFIG_CACHE = cachePath;
    resetClaudeCodeOAuthConfigForTest();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const config = await detectClaudeCodeOAuthConfig();
      // The fallback behavior is unchanged: detection does not fail and does
      // not trust the unreadable cache.
      expect(config.source).toBe("detected");
      const logged = joinedErrors(errorSpy);
      expect(logged).toContain(cachePath);
      expect(logged).toMatch(/cache read failed/i);
      expect(logged).toMatch(/EISDIR/);
    } finally {
      errorSpy.mockRestore();
      restoreCachePathEnv(previousCachePath);
    }
  });

  it("a cache write failure names the cache path and the cause on the error channel, and detection still lands the scanned config", async () => {
    const dir = await makeTempDir("bw7-cache-write");
    const fake = await writeScannableClaudeBinary(dir, "claude");
    // The cache path lives under a regular file: the write-side mkdir fails
    // (ENOTDIR/EEXIST), the B-W7-95-class silent write failure.
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "a regular file masquerading as a directory", "utf-8");
    const cachePath = join(blocker, "kyoli-cache.json");
    process.env.KYOLI_CLAUDE_CODE_PATH = fake;
    const previousCachePath = process.env.KYOLI_CLAUDE_OAUTH_CONFIG_CACHE;
    process.env.KYOLI_CLAUDE_OAUTH_CONFIG_CACHE = cachePath;
    resetClaudeCodeOAuthConfigForTest();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const config = await detectClaudeCodeOAuthConfig();
      // The fallback behavior is unchanged: the failed cache write must not
      // fail detection and must not discard the scanned config.
      expect(config.source).toBe("detected");
      const logged = joinedErrors(errorSpy);
      expect(logged).toContain(cachePath);
      expect(logged).toMatch(/cache write failed/i);
    } finally {
      errorSpy.mockRestore();
      restoreCachePathEnv(previousCachePath);
    }
  });
});

describe("B-W7-100: missing bundled fingerprint fields fail typed at load - no plausible-wrong client identity is fabricated", () => {
  it("the real bundled fingerprint carries every identity-critical field (the happy load)", () => {
    const metadata = getClaudeCodeTemplateMetadata();
    expect(metadata.ccVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(metadata.agentIdentity?.length).toBeGreaterThan(0);
    expect(metadata.systemPrompt?.length).toBeGreaterThan(0);
    expect(metadata.anthropicBeta?.length).toBeGreaterThan(0);
    expect(metadata.headerValues["user-agent"]?.length).toBeGreaterThan(0);
    expect(metadata.headerValues["x-app"]?.length).toBeGreaterThan(0);
    expect(metadata.headerValues["anthropic-version"]?.length).toBeGreaterThan(0);
  });

  it("a bundled fingerprint missing cc_version fails typed naming the missing fields", async () => {
    const { resetModulesBundledFingerprint } = await import("./helpers/bundled-fingerprint-mock");
    try {
      const error = await resetModulesBundledFingerprint({ cc_version: undefined }, () =>
        import("../src/fingerprint-template"),
      ).then(
        (module) => {
          module!.getClaudeCodeTemplateMetadata();
          return undefined as Error | undefined;
        },
        (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
      );

      expect(error?.name).toBe("ClaudeCodeBundledFingerprintError");
      expect(error?.message).toContain("cc_version");
    } finally {
      resetModulesBundledFingerprint(null);
    }
  });

  it("a bundled fingerprint missing the user-agent header fails typed naming the missing fields", async () => {
    const { resetModulesBundledFingerprint } = await import("./helpers/bundled-fingerprint-mock");
    try {
      const error = await resetModulesBundledFingerprint(
        { header_values: {} },
        () => import("../src/fingerprint-template"),
      ).then(
        (module) => {
          module!.getClaudeCodeTemplateMetadata();
          return undefined as Error | undefined;
        },
        (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
      );

      expect(error?.name).toBe("ClaudeCodeBundledFingerprintError");
      expect(error?.message).toContain("header_values[\"user-agent\"]");
    } finally {
      resetModulesBundledFingerprint(null);
    }
  });
});

describe("B-W7-101: a token-endpoint error body is typed - the invalid_grant reason is never lost", () => {
  const oauthConfig = {
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://platform.claude.com/v1/oauth/token",
    scopes: "user:profile",
    baseApiUrl: "https://api.anthropic.com",
    source: "fallback" as const,
  };

  it("a 400 with a JSON invalid_grant body fails typed carrying the oauth error code and description", async () => {
    const error = await refreshClaudeCodeOAuthToken("canary-bw799-refresh-token", {
      config: oauthConfig,
      fetch: (async () =>
        Response.json(
          {
            error: "invalid_grant",
            error_description: "Refresh token is revoked",
          },
          { status: 400 },
        )) as typeof fetch,
    }).then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error?.name).toBe("ClaudeCodeTokenEndpointError");
    expect(error?.message).toContain("400");
    expect(error?.message).toContain("invalid_grant");
    expect(error?.message).toContain("Refresh token is revoked");
    expect((error as unknown as { status?: number })?.status).toBe(400);
  });

  it("a 502 with a non-JSON gateway body still fails typed naming the status and the body excerpt", async () => {
    const error = await refreshClaudeCodeOAuthToken("canary-bw799-refresh-token", {
      config: oauthConfig,
      fetch: (async () =>
        new Response("<html>bad gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        })) as typeof fetch,
    }).then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error?.name).toBe("ClaudeCodeTokenEndpointError");
    expect(error?.message).toContain("502");
    expect(error?.message).toContain("bad gateway");
  });

  it("a 200 with a non-JSON body fails typed instead of degrading into a misleading missing-token error", async () => {
    const error = await refreshClaudeCodeOAuthToken("canary-bw799-refresh-token", {
      config: oauthConfig,
      fetch: (async () =>
        new Response("<html>not json</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })) as typeof fetch,
    }).then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error?.name).toBe("ClaudeCodeTokenEndpointError");
    expect(error?.message).toMatch(/not valid JSON/i);
    expect(error?.message).not.toContain("missing access_token");
  });

  it("a proxy-mangled 200 that embeds token values never quotes them - no content window on a credential-bearing response", async () => {
    const error = await refreshClaudeCodeOAuthToken("canary-bw799-refresh-token", {
      config: oauthConfig,
      fetch: (async () =>
        new Response(
          '{"access_token": "canary-access-1a2b3c4d-value", "refresh_token": "canary-refresh-1a2b3c4d-value", "expires_in": 3600} trailing-proxy-garbage',
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    }).then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error?.name).toBe("ClaudeCodeTokenEndpointError");
    // The canary token values are in the body; the surfaced error must not
    // carry ANY of them, and no body excerpt field at all.
    expect(error?.message).not.toContain("canary-access-1a2b3c4d-value");
    expect(error?.message).not.toContain("canary-refresh-1a2b3c4d-value");
    expect(error?.message).not.toContain("trailing-proxy-garbage");
    expect((error as unknown as { bodyExcerpt?: string })?.bodyExcerpt).toBeUndefined();
    // The dictated surface form: status + "the body is not valid JSON" + the
    // tail-anchored parse position.
    expect(error?.message).toContain("200");
    expect(error?.message).toMatch(/not valid JSON/);
    expect(error?.message).toMatch(/position \d+/);
  });

  it("an error-status non-JSON body keeps its excerpt (the error plane carries descriptions, not tokens)", async () => {
    const error = await refreshClaudeCodeOAuthToken("canary-bw799-refresh-token", {
      config: oauthConfig,
      fetch: (async () =>
        new Response("<html>bad gateway upstream</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        })) as typeof fetch,
    }).then(
      () => undefined as Error | undefined,
      (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
    );

    expect(error?.name).toBe("ClaudeCodeTokenEndpointError");
    expect(error?.message).toContain("502");
    expect(error?.message).toContain("bad gateway upstream");
    expect((error as unknown as { bodyExcerpt?: string })?.bodyExcerpt).toContain("bad gateway");
  });
});
