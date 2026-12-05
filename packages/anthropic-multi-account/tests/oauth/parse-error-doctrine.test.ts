import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resetOAuthConfigDetectionForTest,
  setOAuthConfigDetectionOverridesForTest,
} from "../../src/claude-code/oauth-config/detect";
import { anthropicOAuthTestExports, detectOAuthConfig } from "../../src/oauth/anthropic-oauth";
import { setNodeTokenRequestRunnerForTest } from "../../src/oauth/token-node-request";

const tempDirs: string[] = [];

afterEach(async () => {
  setOAuthConfigDetectionOverridesForTest(null);
  resetOAuthConfigDetectionForTest();
  setNodeTokenRequestRunnerForTest(null);
  delete process.env.ANTHROPIC_MULTI_ACCOUNT_OAUTH_OVERRIDE_PATH;
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

// The doctrine of record (owner ruling, 2026-12-05): typed error surfaces
// never interpolate raw JSON.parse message fragments of file or payload
// content. V8 parse errors quote a window of the input verbatim, so any
// ${error.message} from a JSON.parse carries content into logs/stderr.
// The token-endpoint response body and OpenCode-side credential files are
// credential-bearing, so their parse failures surface path/url +
// cause-class + position + remediation only. Every canary below is
// vendor-free and sub-threshold (canary-1a2b3c4d).
describe("the raw-parse-message doctrine: the oauth override surface never quotes file content", () => {
  it("a corrupt override file names the path, the cause class, and the remediation - never a content fragment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "doctrine-override-"));
    tempDirs.push(dir);
    const overridePath = join(dir, "oauth-override.json");
    await writeFile(overridePath, '{"clientId": "canary-1a2b3c4d", "x": ##}');
    process.env.ANTHROPIC_MULTI_ACCOUNT_OAUTH_OVERRIDE_PATH = overridePath;
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });

    const error: unknown = await detectOAuthConfig().then(
      () => {
        throw new Error("the corrupt override must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("oauth-override.json");
    expect(message).toMatch(/not valid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("clientId");
    expect(message).not.toContain("##");
    expect(message).not.toContain("Unexpected token");
    delete process.env.ANTHROPIC_MULTI_ACCOUNT_OAUTH_OVERRIDE_PATH;
  });
});

describe("the raw-parse-message doctrine: the token endpoint surface never quotes response content", () => {
  it("a malformed token body is never echoed into the error - url, cause class, position, remediation only", async () => {
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
    setNodeTokenRequestRunnerForTest(async () => JSON.stringify({
      ok: true,
      body: '{"access_token": "canary-1a2b3c4d", "x": ##}',
    }));

    const error: unknown = await anthropicOAuthTestExports.postTokenEndpoint(
      "application/json",
      JSON.stringify({ grant_type: "refresh_token" }),
    ).then(
      () => {
        throw new Error("the malformed token body must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/returned invalid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("access_token");
    expect(message).not.toContain("body=");
    expect(message).not.toContain("details=");
    expect(message).not.toContain("Unexpected token");
    expect(message).not.toContain("##");
  });

  it("a malformed node envelope output is never echoed into the error", async () => {
    setOAuthConfigDetectionOverridesForTest({ findCCBinary: () => null });
    setNodeTokenRequestRunnerForTest(async () => '{"ok": true, "body": "canary-1a2b3c4d ##');

    const error: unknown = await anthropicOAuthTestExports.postTokenEndpoint(
      "application/json",
      JSON.stringify({ grant_type: "refresh_token" }),
    ).then(
      () => {
        throw new Error("the malformed envelope must fail typed");
      },
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/returned invalid JSON/);
    expect(message).toMatch(/remediation=/);
    expect(message).not.toContain("canary-1a2b3c4d");
    expect(message).not.toContain("canary");
    expect(message).not.toContain("body=");
    expect(message).not.toContain("details=");
    expect(message).not.toContain("Unexpected token");
    expect(message).not.toContain("##");
  });
});
