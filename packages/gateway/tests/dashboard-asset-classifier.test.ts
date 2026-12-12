import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryAccountStore } from "@kyoli-gam/core";

// readFile is replaced for THIS file only, delegating to the real module
// unless a row arms a controlled rejection. It reaches the failures that no
// real filesystem fixture can produce portably (EINVAL, errors without an
// errno code, non-Error rejections). The assets root itself is a real
// directory with a real asset file: createGateway validates it at startup
// (AzDO 2968), and the controlled rejections arm per test on the mocked
// readFile.
const controlled = vi.hoisted(() => ({ rejection: undefined as { reason: unknown } | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (controlled.rejection) throw controlled.rejection.reason;
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const { createGateway } = await import("../src");

function errnoError(code: string): Error {
  return Object.assign(new Error(`${code}: controlled`), { code });
}

async function fetchAsset(requestName = "app.js"): Promise<{
  response: Response;
  errorLog: ReturnType<typeof vi.spyOn>;
}> {
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const root = await mkdtemp(join(tmpdir(), "kyoli-dashboard-classifier-"));
  fixtureRoots.push(root);
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "assets", "app.js"), "console.log('dashboard');", "utf8");
  const gateway = createGateway({
    dashboardAssetsDir: root,
    accounts: new MemoryAccountStore(),
    providers: [],
  });
  const response = await gateway.fetch(new Request(`http://127.0.0.1:2021/dashboard/assets/${requestName}`));
  return { response, errorLog };
}

// Roots are removed after each test so runs leave no temp litter.
const fixtureRoots: string[] = [];

describe("dashboard asset read-failure classification (B-W7-139.1)", () => {
  afterEach(async () => {
    controlled.rejection = undefined;
    vi.restoreAllMocks();
    for (const root of fixtureRoots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("answers EINVAL (an unusable client-chosen name) with a 404 and no error log", async () => {
    controlled.rejection = { reason: errnoError("EINVAL") };
    const { response, errorLog } = await fetchAsset();
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { type: string } }).error.type).toBe("not_found");
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "EPERM", "EIO", "EMFILE"])("answers a server-side %s with a typed 500 carrying the errno code", async (code) => {
    controlled.rejection = { reason: errnoError(code) };
    const { response, errorLog } = await fetchAsset();
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("dashboard_asset_read_failed");
    expect(body.error.message).toContain(`(${code})`);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(String(errorLog.mock.calls[0]?.[0])).toContain(`code=${code}`);
  });

  it("answers an error without an errno code with a typed 500 carrying the error name, never a 404", async () => {
    controlled.rejection = { reason: new RangeError("controlled non-errno failure") };
    const { response, errorLog } = await fetchAsset();
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("dashboard_asset_read_failed");
    expect(body.error.message).toContain("(RangeError)");
    expect(body.error.message).not.toContain("controlled non-errno failure");
    expect(String(errorLog.mock.calls[0]?.[0])).toContain("code=RangeError");
  });

  it("answers a non-Error rejection with a typed 500 carrying UNKNOWN, never a 404", async () => {
    controlled.rejection = { reason: "not an error object" };
    const { response, errorLog } = await fetchAsset();
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("(UNKNOWN)");
    expect(String(errorLog.mock.calls[0]?.[0])).toContain("code=UNKNOWN");
  });

  it("serves the asset through the real readFile when no rejection is armed (the mock delegates)", async () => {
    const { response } = await fetchAsset();
    // No rejection is armed and <root>/assets/app.js exists: the delegated
    // real readFile serves the bytes (200), proving the mock delegates.
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("console.log('dashboard');");
  });

  // The code points just outside each escaped range edge must stay literal in
  // the logged path (an over-wide escape would mangle legitimate names) while
  // the line stays a single line. The read is controlled, so unassigned code
  // points such as U+2065 (which no filesystem accepts as a name) are usable.
  it.each([
    ["U+0020 space, above the C0 set", 0x20],
    ["U+007E tilde, below DEL", 0x7e],
    ["U+00A0 no-break space, above C1", 0xa0],
    ["U+2027 hyphenation point, below U+2028", 0x2027],
    ["U+202F narrow no-break space, above the bidi overrides", 0x202f],
    ["U+2065 unassigned, below the bidi isolates", 0x2065],
    ["U+206A inhibit symmetric swapping, above the bidi isolates", 0x206a],
  ])("leaves %s literal in the log and keeps the line single", async (_label, codePoint) => {
    controlled.rejection = { reason: errnoError("EACCES") };
    const character = String.fromCodePoint(codePoint);
    const { response, errorLog } = await fetchAsset(`e${encodeURIComponent(character)}.js`);
    expect(response.status).toBe(500);
    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = String(errorLog.mock.calls[0]?.[0]);
    expect(logged).toContain(`e${character}.js`);
    expect(logged).not.toContain(`\\u${codePoint.toString(16).padStart(4, "0")}`);
    expect(logged).not.toMatch(/[\n\r]/);
  });

  // Every occurrence must be escaped, not just the first: a path carrying
  // several characters from the extra-escape set (DEL/C1, U+2028/2029, bidi)
  // must not keep any of them raw in the log line (log injection).
  it("escapes every occurrence of repeated control and direction characters in the logged path", async () => {
    controlled.rejection = { reason: errnoError("EACCES") };
    const name = "a\u202e\u202eb\u2028\u2028c\u0085\u0085\u2067\u2067.js";
    const { response, errorLog } = await fetchAsset(encodeURIComponent(name));
    expect(response.status).toBe(500);
    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = String(errorLog.mock.calls[0]?.[0]);
    expect(logged).not.toMatch(/[\u0080-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    for (const escaped of ["\\u202e", "\\u2028", "\\u0085", "\\u2067"]) {
      expect(logged.split(escaped).length - 1).toBe(2);
    }
    expect(logged).toContain("a\\u202e\\u202eb\\u2028\\u2028c\\u0085\\u0085\\u2067\\u2067.js");
  });
});
