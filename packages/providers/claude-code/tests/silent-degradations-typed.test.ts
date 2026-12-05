import { mkdir, access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialUnavailableError } from "@kyoli-gam/core";
import { refreshClaudeCodeAccountMetadata } from "../src/oauth";
import {
  detectClaudeCodeOAuthConfig,
  resetClaudeCodeOAuthConfigForTest,
} from "../src/oauth-config";
import {
  _resetClaudeCodeModelCatalogForTest,
  createClaudeCodeModelCatalog,
  type ClaudeCodeModelCatalogOptions,
} from "../src/model-catalog";
import {
  loadTemplate,
  refreshLiveFingerprintAsync,
  setFingerprintCaptureTestOverridesForTest,
} from "../src/fingerprint-capture";

const tempDirs: string[] = [];

afterEach(async () => {
  setFingerprintCaptureTestOverridesForTest(null);
  delete process.env.KYOLI_CLAUDE_CODE_PATH;
  resetClaudeCodeOAuthConfigForTest();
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
