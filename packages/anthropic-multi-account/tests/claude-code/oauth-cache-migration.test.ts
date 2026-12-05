import { afterEach, describe, expect, test, vi } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import {
  loadCache,
  resetOAuthConfigDetectionForTest,
  saveCache,
  setOAuthConfigDetectionOverridesForTest,
} from "../../src/claude-code/oauth-config/detect";
import { setupTestEnv } from "../helpers";

const DEFAULT_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const DEFAULT_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const DEFAULT_BASE_API_URL = "https://api.anthropic.com";
const CANONICAL_SCOPES = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const LEGACY_SCOPES = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

afterEach(() => {
  resetOAuthConfigDetectionForTest();
  vi.restoreAllMocks();
});

describe("oauth cache migration", () => {
  test("drops legacy 5-scope cache entries while preserving canonical 6-scope entries", async () => {
    const { dir, cleanup } = await setupTestEnv();

    try {
      await writeFile(`${dir}/anthropic-oauth-config-cache.json`, JSON.stringify({
        entries: {
          legacy: {
            clientId: "11111111-1111-4111-8111-111111111111",
            authorizeUrl: DEFAULT_AUTHORIZE_URL,
            tokenUrl: DEFAULT_TOKEN_URL,
            scopes: LEGACY_SCOPES,
            baseApiUrl: DEFAULT_BASE_API_URL,
          },
          canonical: {
            clientId: "11111111-1111-4111-8111-111111111111",
            authorizeUrl: DEFAULT_AUTHORIZE_URL,
            tokenUrl: DEFAULT_TOKEN_URL,
            scopes: CANONICAL_SCOPES,
            baseApiUrl: DEFAULT_BASE_API_URL,
          },
        },
        savedAt: Date.now(),
      }, null, 2));

      const entries = await loadCache();

      expect(entries.legacy).toBeUndefined();
      expect(entries.canonical?.scopes).toBe(CANONICAL_SCOPES);
    } finally {
      await cleanup();
    }
  });

  test("drops cache entries polluted with Google Cloud scope URLs", async () => {
    const { dir, cleanup } = await setupTestEnv();

    try {
      await writeFile(`${dir}/anthropic-oauth-config-cache.json`, JSON.stringify({
        entries: {
          polluted: {
            clientId: "11111111-1111-4111-8111-111111111111",
            authorizeUrl: DEFAULT_AUTHORIZE_URL,
            tokenUrl: DEFAULT_TOKEN_URL,
            scopes: "org:create_api_key user:profile https://www.googleapis.com/auth/cloud-platform user:inference",
            baseApiUrl: DEFAULT_BASE_API_URL,
          },
        },
        savedAt: Date.now(),
      }, null, 2));

      const entries = await loadCache();

      expect(entries.polluted).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  test("drops cache entries missing org:create_api_key even when other OAuth fields are valid", async () => {
    const { dir, cleanup } = await setupTestEnv();

    try {
      await writeFile(`${dir}/anthropic-oauth-config-cache.json`, JSON.stringify({
        entries: {
          missingScope: {
            clientId: "11111111-1111-4111-8111-111111111111",
            authorizeUrl: DEFAULT_AUTHORIZE_URL,
            tokenUrl: DEFAULT_TOKEN_URL,
            scopes: "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
            baseApiUrl: DEFAULT_BASE_API_URL,
          },
        },
        savedAt: Date.now(),
      }, null, 2));

      const entries = await loadCache();

      expect(entries.missingScope).toBeUndefined();
    } finally {
      await cleanup();
    }
  });
});

describe("B-W7-118: the oauth config cache fails loud instead of silently wiping or vanishing", () => {
  function loggedLines(spy: ReturnType<typeof vi.spyOn>): string {
    return spy.mock.calls.map((call: unknown[]) => call.map((part: unknown) => String(part)).join(" ")).join("\n");
  }

  function canonicalPayload(): {
    clientId: string;
    authorizeUrl: string;
    tokenUrl: string;
    scopes: string;
    baseApiUrl: string;
  } {
    return {
      clientId: "11111111-1111-4111-8111-111111111111",
      authorizeUrl: DEFAULT_AUTHORIZE_URL,
      tokenUrl: DEFAULT_TOKEN_URL,
      scopes: CANONICAL_SCOPES,
      baseApiUrl: DEFAULT_BASE_API_URL,
    };
  }

  test("a missing cache file is the clean no-cache-yet state: silent empty load", async () => {
    const { cleanup } = await setupTestEnv();

    try {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const entries = await loadCache();

      expect(entries).toEqual({});
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  test("a corrupt cache file warns naming the path and the cause, then proceeds empty", async () => {
    const { dir, cleanup } = await setupTestEnv();

    try {
      const cachePath = `${dir}/anthropic-oauth-config-cache.json`;
      await writeFile(cachePath, "{ this is not valid json");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const entries = await loadCache();

      expect(entries).toEqual({});
      const logged = loggedLines(errorSpy);
      expect(logged).toContain(cachePath);
      expect(logged).toMatch(/cache read failed/i);
      expect(logged).toMatch(/NOT silently ignored/i);
    } finally {
      await cleanup();
    }
  });

  test("a save over an unreadable cache is skipped: the existing cache file is preserved verbatim", async () => {
    const { dir, cleanup } = await setupTestEnv();

    try {
      const cachePath = `${dir}/anthropic-oauth-config-cache.json`;
      const preserved = JSON.stringify({
        entries: { oldhash: canonicalPayload() },
        savedAt: 1,
      }, null, 2);
      await writeFile(cachePath, preserved);
      setOAuthConfigDetectionOverridesForTest({
        readCacheEntries: async () => {
          throw Object.assign(new Error("read blocked"), { code: "EACCES" });
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await saveCache("newhash", canonicalPayload());

      expect(await readFile(cachePath, "utf-8")).toBe(preserved);
      const logged = loggedLines(errorSpy);
      expect(logged).toContain(cachePath);
      expect(logged).toContain("EACCES");
      expect(logged).toMatch(/save is skipped/i);
      expect(logged).toMatch(/preserved/i);
    } finally {
      await cleanup();
    }
  });

  test("a save with no prior cache proceeds silently to a fresh file", async () => {
    const { dir, cleanup } = await setupTestEnv();

    try {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await saveCache("freshhash", canonicalPayload());

      expect(errorSpy).not.toHaveBeenCalled();
      const raw = JSON.parse(
        await readFile(`${dir}/anthropic-oauth-config-cache.json`, "utf-8"),
      ) as { entries: Record<string, unknown> };
      expect(raw.entries.freshhash).toBeDefined();
    } finally {
      await cleanup();
    }
  });

  test("a failed cache write warns and stays best-effort (no throw)", async () => {
    const { dir, cleanup } = await setupTestEnv();

    try {
      const blocker = `${dir}/blocker`;
      await writeFile(blocker, "a regular file, not a directory");
      process.env.OPENCODE_CONFIG_DIR = blocker;
      const cachePath = `${blocker}/anthropic-oauth-config-cache.json`;
      // The read is overridden to succeed so the REAL write path is what
      // fails against the blocked directory - the injected read replaces
      // the file access, never the save logic around it.
      setOAuthConfigDetectionOverridesForTest({
        readCacheEntries: async () => ({}),
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(saveCache("hash", canonicalPayload())).resolves.toBeUndefined();

      const logged = loggedLines(errorSpy);
      expect(logged).toContain(cachePath);
      expect(logged).toMatch(/cache write failed/i);
      expect(logged).toMatch(/best-effort|will not persist/i);
    } finally {
      await cleanup();
    }
  });
});
