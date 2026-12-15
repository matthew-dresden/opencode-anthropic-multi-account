import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  buildAppJwtPayload,
  coerceAppId,
  MintAppTokenError,
  mintAppToken,
  parsePermissions,
  signAppJwt,
} from "../../scripts/mint-app-token.mjs";

// The production regression (run 49436184283): GitHub answered the mint with
// 401 "'Issuer' claim ('iss') must be an Integer" because the JWT rode the
// raw secret STRING as the iss claim. These tests pin the fix at every layer
// the type crosses: the coercion, the payload, the SIGNED wire format, and
// the exchange that puts the JWT on the Authorization header. Real RSA keys,
// real signatures, real JSON decode of the wire segments - no stub JWTs.

// deterministic RSA fixtures (2048 is fast enough for a suite; the keys are
// test-local and carry no authority)
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
// the secret-editor shape: a PEM with ESCAPED newlines, like a pasted GH_APP_PRIVATE_KEY
const privateKeyEscaped = privateKey.replaceAll("\n", "\\n");

const NOW = 1_000_000; // fixed clock, unix seconds
const APP_ID = "1234567";
const base64urlDecode = (segment: string) => Buffer.from(segment, "base64url").toString("utf8");
// the three-segment JWS split, asserted at every call site before the parts
// are read (the `!` assertions below are honest only behind this)
const splitJwt = (token: string): [string, string, string] => {
  const segments = token.split(".");
  expect(segments.length).toBe(3);
  return [segments[0]!, segments[1]!, segments[2]!];
};

describe("coerceAppId (the fail-closed integer guard)", () => {
  test("a clean numeric secret becomes a number", () => {
    const coerced = coerceAppId("1234567");
    expect(typeof coerced).toBe("number");
    expect(coerced).toBe(1234567);
  });

  test("secret-editor whitespace is trimmed, not refused", () => {
    expect(coerceAppId(" 1234567\n")).toBe(1234567);
  });

  test("a quoted value refuses loud (the JSON-pasted-secret shape)", () => {
    expect(() => coerceAppId('"1234567"')).toThrow(MintAppTokenError);
    expect(() => coerceAppId('"1234567"')).toThrow(/iss/);
  });

  test("a client-id form refuses (the app id is numeric, not Iv1.*)", () => {
    expect(() => coerceAppId("Iv1.8a61f9b3a7abaabc")).toThrow(/digits-only/);
  });

  test("empty, fractional, spaced and hex-ish values refuse", () => {
    for (const bad of ["", "   ", "12.5", "12 34", "0x10", "1234567x"]) {
      expect(() => coerceAppId(bad)).toThrow(MintAppTokenError);
    }
  });

  test("a digit string beyond the safe-integer range refuses", () => {
    expect(() => coerceAppId("9007199254740993")).toThrow(/safe-integer/);
  });

  test("a non-string refuses", () => {
    expect(() => coerceAppId(undefined)).toThrow(MintAppTokenError);
    expect(() => coerceAppId(1234567)).toThrow(MintAppTokenError);
  });
});

describe("buildAppJwtPayload (the iss-is-integer regression pin)", () => {
  test("the payload's iss claim is a NUMBER, never the raw string", () => {
    const payload = buildAppJwtPayload({ appId: APP_ID, nowSeconds: NOW });
    expect(typeof payload.iss).toBe("number");
    expect(payload.iss).toBe(1234567);
  });

  test("the clock margins match the upstream mint (30s skew, 10min life)", () => {
    const payload = buildAppJwtPayload({ appId: APP_ID, nowSeconds: NOW });
    expect(payload.iat).toBe(NOW - 30);
    expect(payload.exp).toBe(NOW + 600);
  });

  test("a non-numeric app id refuses BEFORE a payload exists (fail-closed)", () => {
    expect(() => buildAppJwtPayload({ appId: '"1234567"', nowSeconds: NOW })).toThrow(MintAppTokenError);
  });

  test("a non-integer clock refuses", () => {
    expect(() => buildAppJwtPayload({ appId: APP_ID, nowSeconds: 1.5 })).toThrow(MintAppTokenError);
    expect(() => buildAppJwtPayload({ appId: APP_ID, nowSeconds: -1 })).toThrow(MintAppTokenError);
  });
});

describe("signAppJwt (real keys, real signatures - no stub JWTs)", () => {
  test("the SIGNED wire payload decodes to a number iss", () => {
    const [headerSegment, payloadSegment, signatureSegment] = splitJwt(signAppJwt({ appId: APP_ID, privateKey, nowSeconds: NOW }));
    expect(JSON.parse(base64urlDecode(headerSegment))).toEqual({ alg: "RS256", typ: "JWT" });
    const wirePayload = JSON.parse(base64urlDecode(payloadSegment));
    // THE regression: the wire-format iss is a JSON number
    expect(typeof wirePayload.iss).toBe("number");
    expect(wirePayload.iss).toBe(1234567);
    expect(wirePayload.iat).toBe(NOW - 30);
    expect(wirePayload.exp).toBe(NOW + 600);
    expect(signatureSegment.length).toBeGreaterThan(0);
  });

  test("the RS256 signature verifies over the signing input", () => {
    const [headerSegment, payloadSegment, signatureSegment] = splitJwt(signAppJwt({ appId: APP_ID, privateKey, nowSeconds: NOW }));
    const verified = createVerify("RSA-SHA256")
      .update(`${headerSegment}.${payloadSegment}`)
      .verify(publicKey, Buffer.from(signatureSegment, "base64url"));
    expect(verified).toBe(true);
  });

  test("a tampered payload fails verification", () => {
    const [headerSegment, payloadSegment, signatureSegment] = splitJwt(signAppJwt({ appId: APP_ID, privateKey, nowSeconds: NOW }));
    const tampered = JSON.parse(base64urlDecode(payloadSegment));
    tampered.iss = "1234567"; // the production failure shape, injected
    const tamperedToken = `${headerSegment}.${Buffer.from(JSON.stringify(tampered)).toString("base64url")}.${signatureSegment}`;
    const [tamperedHeader, tamperedPayload, tamperedSignature] = splitJwt(tamperedToken);
    const verified = createVerify("RSA-SHA256")
      .update(`${tamperedHeader}.${tamperedPayload}`)
      .verify(publicKey, Buffer.from(tamperedSignature, "base64url"));
    expect(verified).toBe(false);
  });

  test("a PEM with escaped newlines (the secret-editor shape) signs fine", () => {
    const [, payloadSegment] = splitJwt(signAppJwt({ appId: APP_ID, privateKey: privateKeyEscaped, nowSeconds: NOW }));
    expect(typeof JSON.parse(base64urlDecode(payloadSegment)).iss).toBe("number");
  });

  test("an empty or unreadable key refuses typed", () => {
    expect(() => signAppJwt({ appId: APP_ID, privateKey: "", nowSeconds: NOW })).toThrow(/private key is empty/);
    expect(() => signAppJwt({ appId: APP_ID, privateKey: "not a pem", nowSeconds: NOW })).toThrow(/not a readable RSA PEM/);
  });
});

describe("mintAppToken (the exchange, over injected fetch)", () => {
  const okJson = (body: unknown, status = 200): Response =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

  function fakeFetch(calls: Array<{ url: string; init?: RequestInit }>): typeof globalThis.fetch {
    return async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith(`/repos/owner/repo/installation`)) return okJson({ id: 42 });
      if (url.endsWith(`/app/installations/42/access_tokens`)) {
        return okJson({ token: "ghs_faketoken", expires_at: "2026-12-15T01:23:07Z" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
  }

  test("resolves the installation and mints the scoped token", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const minted = await mintAppToken({
      repo: "owner/repo",
      appId: APP_ID,
      privateKey,
      permissions: { contents: "write", pull_requests: "write" },
      nowSeconds: NOW,
      fetchImpl: fakeFetch(calls),
    });
    expect(minted).toEqual({ token: "ghs_faketoken", installationId: 42, expiresAt: "2026-12-15T01:23:07Z" });
    expect(calls.length).toBe(2);
    expect(calls[0]!.url).toBe("https://api.github.com/repos/owner/repo/installation");
    expect(calls[1]!.url).toBe("https://api.github.com/app/installations/42/access_tokens");
    expect(calls[1]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ permissions: { contents: "write", pull_requests: "write" } });
  });

  test("the Authorization JWT on the wire carries a NUMBER iss (the end-to-end pin)", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    await mintAppToken({
      repo: "owner/repo",
      appId: APP_ID,
      privateKey,
      permissions: { contents: "write" },
      nowSeconds: NOW,
      fetchImpl: fakeFetch(calls),
    });
    for (const call of calls) {
      const header = String((call.init?.headers as Record<string, string>)?.authorization);
      expect(header.startsWith("bearer ")).toBe(true);
      const wirePayload = JSON.parse(base64urlDecode(header.slice("bearer ".length).split(".")[1]!));
      expect(typeof wirePayload.iss).toBe("number");
      expect(wirePayload.iss).toBe(1234567);
    }
  });

  test("an uninstalled app refuses typed (404)", async () => {
    const refusal = async () => okJson({ message: "Not Found" }, 404);
    await expect(
      mintAppToken({ repo: "owner/repo", appId: APP_ID, privateKey, permissions: { contents: "write" }, nowSeconds: NOW, fetchImpl: refusal as unknown as typeof globalThis.fetch }),
    ).rejects.toThrow(/not installed on the repository/);
  });

  test("a refused JWT surfaces GitHub's message typed (the production 401 shape)", async () => {
    const refusal = async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/installation")) return okJson({ message: "'Issuer' claim ('iss') must be an Integer" }, 401);
      throw new Error(`unexpected fetch: ${String(input)}`);
    };
    await expect(
      mintAppToken({ repo: "owner/repo", appId: APP_ID, privateKey, permissions: { contents: "write" }, nowSeconds: NOW, fetchImpl: refusal as unknown as typeof globalThis.fetch }),
    ).rejects.toThrow(/installation read failed with HTTP 401.*'Issuer' claim \('iss'\) must be an Integer/s);
  });

  test("a refused token mint surfaces typed (non-200 on access_tokens)", async () => {
    const refusal = async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/installation")) return okJson({ id: 42 });
      if (String(input).endsWith("/access_tokens")) return okJson({ message: "Requested permissions are not granted to this App" }, 422);
      throw new Error(`unexpected fetch: ${String(input)}`);
    };
    await expect(
      mintAppToken({ repo: "owner/repo", appId: APP_ID, privateKey, permissions: { contents: "write" }, nowSeconds: NOW, fetchImpl: refusal as unknown as typeof globalThis.fetch }),
    ).rejects.toThrow(/mint failed with HTTP 422/);
  });

  test("a malformed OWNER/REPO refuses before any network", async () => {
    const network = async () => {
      throw new Error("network must not be touched");
    };
    await expect(
      mintAppToken({ repo: "not-a-repo", appId: APP_ID, privateKey, permissions: { contents: "write" }, nowSeconds: NOW, fetchImpl: network }),
    ).rejects.toThrow(/OWNER\/REPO/);
  });

  test("an off-allowlist permission refuses before any network", async () => {
    const network = async () => {
      throw new Error("network must not be touched");
    };
    await expect(
      mintAppToken({ repo: "owner/repo", appId: APP_ID, privateKey, permissions: { administration: "write" as never }, nowSeconds: NOW, fetchImpl: network }),
    ).rejects.toThrow(/allowlist/);
    await expect(
      mintAppToken({ repo: "owner/repo", appId: APP_ID, privateKey, permissions: { metadata: "write" }, nowSeconds: NOW, fetchImpl: network }),
    ).rejects.toThrow(/not allowed for the scope/);
  });
});

describe("parsePermissions (the CLI grammar)", () => {
  test("comma-separated pairs canonicalize hyphens to GitHub's spelling", () => {
    expect(parsePermissions("contents=write,pull-requests=write")).toEqual({ contents: "write", pull_requests: "write" });
  });

  test("malformed pairs, duplicates and empties refuse typed", () => {
    expect(() => parsePermissions("contents")).toThrow(/scope=value/);
    expect(() => parsePermissions("contents=write,contents=read")).toThrow(/twice/);
    expect(() => parsePermissions("")).toThrow(/empty/);
    expect(() => parsePermissions("administration=write")).toThrow(/allowlist/);
  });
});

describe("the CLI (spawned, no network)", () => {
  const scriptUrl = fileURLToPath(import.meta.url);
  const repoRoot = scriptUrl.replace(/\/tests\/scripts\/mint-app-token\.test\.ts$/, "");
  const cli = `${repoRoot}/scripts/mint-app-token.mjs`;
  const baseArgs = ["--repo", "owner/repo", "--permissions", "contents=write"];

  test("a missing GH_APP_ID refuses typed and exits 1 before any network", () => {
    const run = spawnSync(process.execPath, [cli, ...baseArgs, "--output", "/dev/null"], {
      env: { ...process.env, GH_APP_ID: "", GH_APP_PRIVATE_KEY: privateKeyEscaped },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/GH_APP_ID environment is empty/);
    expect(run.stderr).not.toMatch(/ghs_/);
  });

  test("missing required arguments refuse typed and exit 1", () => {
    const run = spawnSync(process.execPath, [cli, "--permissions", "contents=write"], {
      env: { ...process.env, GH_APP_ID: APP_ID, GH_APP_PRIVATE_KEY: privateKeyEscaped },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/a required argument is missing/);
  });

  test("a non-numeric app id refuses typed and exits 1 (the production dirty-secret shape, fail-closed)", () => {
    const run = spawnSync(process.execPath, [cli, ...baseArgs, "--output", "/dev/null"], {
      env: { ...process.env, GH_APP_ID: '"1234567"', GH_APP_PRIVATE_KEY: privateKeyEscaped },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/iss claim must be an integer/);
    expect(run.stderr).not.toMatch(/ghs_/);
  });
});
