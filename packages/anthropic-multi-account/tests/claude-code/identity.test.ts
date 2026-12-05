import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { join } from "node:path";

type FsModule = typeof import("node:fs");
type OsModule = typeof import("node:os");

const readFileSyncMock = vi.fn();
const readdirSyncMock = vi.fn();
const homedirMock = vi.fn();

vi.doMock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<FsModule>()),
  readFileSync: readFileSyncMock,
  readdirSync: readdirSyncMock,
}));

vi.doMock("node:os", async (importOriginal) => ({
  ...(await importOriginal<OsModule>()),
  homedir: homedirMock,
}));

const { loadClaudeIdentity, loadClaudeIdentityWithFailures } = await import("../../src/claude-code/identity");

beforeEach(() => {
  readFileSyncMock.mockReset();
  readdirSyncMock.mockReset();
  homedirMock.mockReset();
  homedirMock.mockReturnValue("/mock-home");
});

afterAll(() => {
  vi.doUnmock("node:fs");
  vi.doUnmock("node:os");
});

describe("loadClaudeIdentity", () => {
  test("returns identity from the first matching file", () => {
    readdirSyncMock.mockReturnValue([]);
    readFileSyncMock.mockImplementation(((path: Parameters<FsModule["readFileSync"]>[0]) => {
      expect(path).toBe(join("/mock-home", ".claude.json"));
      return JSON.stringify({
        userID: "dev-123",
        oauthAccount: {
          accountUuid: "acc-456",
        },
      });
    }) as never);

    expect(loadClaudeIdentity()).toEqual({
      deviceId: "dev-123",
      accountUuid: "acc-456",
    });
  });

  test("returns empty identity when every candidate file is missing", () => {
    readdirSyncMock.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    readFileSyncMock.mockImplementation(() => {
      throw new Error("ENOENT");
    });

    expect(loadClaudeIdentity()).toEqual({
      deviceId: "",
      accountUuid: "",
    });
  });

  test("returns empty identity when JSON is malformed", () => {
    readdirSyncMock.mockReturnValue([]);
    readFileSyncMock.mockReturnValue("not json" as never);

    expect(loadClaudeIdentity()).toEqual({
      deviceId: "",
      accountUuid: "",
    });
  });

  test("falls back through configured search order and prefers newest backup file first", () => {
    readdirSyncMock.mockReturnValue([
      ".claude.json.backup.2026-01-01T00-00-00Z",
      ".claude.json.backup.2026-03-01T00-00-00Z",
      "ignore-me.json",
    ] as never);

    readFileSyncMock.mockImplementation(((path: Parameters<FsModule["readFileSync"]>[0]) => {
      if (path === join("/mock-home", ".claude.json")) {
        throw new Error("ENOENT");
      }

      if (path === join("/mock-home", ".claude", ".claude.json")) {
        // An identity-less record (no userID, no account uuid anywhere):
        // the search falls through to the next candidate. A file carrying
        // only an accountUuid would be identity-bearing since B-W7-54's
        // persistence redesign, so this fixture uses a record with neither.
        return JSON.stringify({ projectSettings: {} });
      }

      if (path === join("/mock-home", ".claude", "claude.json")) {
        throw new Error("ENOENT");
      }

      if (path === join("/mock-home", ".claude", "backups", ".claude.json.backup.2026-03-01T00-00-00Z")) {
        return JSON.stringify({
          userID: "dev-newest",
          accountUuid: "acc-newest",
        });
      }

      throw new Error(`unexpected path: ${String(path)}`);
    }) as never);

    expect(loadClaudeIdentity()).toEqual({
      deviceId: "dev-newest",
      accountUuid: "acc-newest",
    });

    expect(readFileSyncMock.mock.calls.map(([path]) => path)).toEqual([
      join("/mock-home", ".claude.json"),
      join("/mock-home", ".claude", ".claude.json"),
      join("/mock-home", ".claude", "claude.json"),
      join("/mock-home", ".claude", "backups", ".claude.json.backup.2026-03-01T00-00-00Z"),
    ]);
  });
});

describe("loadClaudeIdentityWithFailures (B-W7-55)", () => {
  test("reports a present-but-unreadable candidate as a typed failure instead of silently skipping it", () => {
    readdirSyncMock.mockReturnValue([] as never);
    readFileSyncMock.mockImplementation(((path: Parameters<FsModule["readFileSync"]>[0]) => {
      if (path === join("/mock-home", ".claude.json")) {
        throw Object.assign(new Error("EACCES: permission denied, open '/mock-home/.claude.json'"), { code: "EACCES" });
      }

      throw new Error("ENOENT");
    }) as never);

    expect(loadClaudeIdentity()).toEqual({ deviceId: "", accountUuid: "" });

    const load = loadClaudeIdentityWithFailures();
    expect(load.identity).toEqual({ deviceId: "", accountUuid: "" });
    expect(load.readFailures).toEqual([
      { path: join("/mock-home", ".claude.json"), cause: expect.stringContaining("EACCES") },
    ]);
  });

  test("reports a malformed candidate as a typed failure instead of silently skipping it", () => {
    readdirSyncMock.mockReturnValue([] as never);
    readFileSyncMock.mockImplementation(((path: Parameters<FsModule["readFileSync"]>[0]) => {
      if (path === join("/mock-home", ".claude.json")) {
        // Corruption beside a credential-shaped field: the raw V8 parse
        // message embeds a content window, so the surfaced cause must never
        // quote it (~/.claude.json carries apiKey material).
        return `{"userID":"u1","apiKey": canary-1a2b3c4d-xyz,"n":1}` as never;
      }

      throw new Error("ENOENT");
    }) as never);

    const load = loadClaudeIdentityWithFailures();
    expect(load.identity).toEqual({ deviceId: "", accountUuid: "" });
    expect(load.readFailures).toHaveLength(1);
    expect(load.readFailures[0]?.path).toBe(join("/mock-home", ".claude.json"));
    const cause = load.readFailures[0]?.cause ?? "";
    expect(cause).toBeTruthy();
    expect(cause).not.toContain("canary-1a2b3c4d");
    expect(cause).not.toContain("apiKey");
    expect(cause).not.toContain("userID");
    expect(cause).not.toContain("Unexpected token");
    expect(cause).not.toContain("is not valid JSON");
    expect(cause).toMatch(/^JSON parse failed/);
  });

  test("carries the parse-failure position when the parser message exposes one", () => {
    readdirSyncMock.mockReturnValue([] as never);
    readFileSyncMock.mockImplementation(((path: Parameters<FsModule["readFileSync"]>[0]) => {
      if (path === join("/mock-home", ".claude.json")) {
        // A truncated tail: V8's message for this class carries the offset,
        // so the surfaced cause keeps the position figure only.
        return `{"userID":"u1","apiKey":"k","n":1` as never;
      }

      throw new Error("ENOENT");
    }) as never);

    const load = loadClaudeIdentityWithFailures();
    expect(load.identity).toEqual({ deviceId: "", accountUuid: "" });
    expect(load.readFailures).toHaveLength(1);
    expect(load.readFailures[0]?.path).toBe(join("/mock-home", ".claude.json"));
    const cause = load.readFailures[0]?.cause ?? "";
    expect(cause).toMatch(/^JSON parse failed at position \d+$/);
    expect(cause).not.toContain("apiKey");
    expect(cause).not.toContain("userID");
  });

  test("keeps candidates that are simply absent silent (absence is legitimate, not a degradation)", () => {
    readdirSyncMock.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    readFileSyncMock.mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const load = loadClaudeIdentityWithFailures();
    expect(load.identity).toEqual({ deviceId: "", accountUuid: "" });
    expect(load.readFailures).toEqual([]);
  });

  test("a failure on an earlier candidate still rides on a later candidate's successful identity", () => {
    readdirSyncMock.mockReturnValue([] as never);
    readFileSyncMock.mockImplementation(((path: Parameters<FsModule["readFileSync"]>[0]) => {
      if (path === join("/mock-home", ".claude.json")) {
        throw Object.assign(new Error("EACCES: permission denied, open '/mock-home/.claude.json'"), { code: "EACCES" });
      }

      if (path === join("/mock-home", ".claude", ".claude.json")) {
        return JSON.stringify({ userID: "dev-b55", accountUuid: "acc-b55" });
      }

      throw new Error("ENOENT");
    }) as never);

    const load = loadClaudeIdentityWithFailures();
    expect(load.identity).toEqual({ deviceId: "dev-b55", accountUuid: "acc-b55" });
    expect(load.readFailures).toEqual([
      { path: join("/mock-home", ".claude.json"), cause: expect.stringContaining("EACCES") },
    ]);
  });

  test("an unreadable backups directory rides as a failure (non-ENOENT) without blocking the main candidates", () => {
    readdirSyncMock.mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied, scandir '/mock-home/.claude/backups'"), { code: "EACCES" });
    });
    readFileSyncMock.mockImplementation(((path: Parameters<FsModule["readFileSync"]>[0]) => {
      if (path === join("/mock-home", ".claude.json")) {
        return JSON.stringify({ userID: "dev-b55-main", accountUuid: "acc-b55-main" });
      }

      throw new Error("ENOENT");
    }) as never);

    const load = loadClaudeIdentityWithFailures();
    expect(load.identity).toEqual({ deviceId: "dev-b55-main", accountUuid: "acc-b55-main" });
    expect(load.readFailures).toEqual([
      { path: join("/mock-home", ".claude", "backups"), cause: expect.stringContaining("EACCES") },
    ]);
  });
});
