import { describe, expect, it } from "vitest";
import { bearerAuthorization } from "opencode-multi-account-core";
import { refreshClaudeCodeOAuthToken, type ClaudeCodeTokenEndpointError } from "../src/oauth";
import { fabricateKey } from "../../../multi-account-core/tests/support/key-fixtures";

const OAUTH_CONFIG = {
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  authorizeUrl: "https://claude.ai/oauth/authorize",
  tokenUrl: "https://platform.claude.com/v1/oauth/token",
  scopes: "user:profile",
  baseApiUrl: "https://api.anthropic.com",
  source: "fallback" as const,
};

// The error excerpt is 200 characters long (src/oauth.ts bodyExcerpt).
const EXCERPT_CHARS = 200;
const FRAGMENT_CHARS = 16;

function fragmentsOf(key: string): string[] {
  const fragments: string[] = [];
  for (let start = 0; start + FRAGMENT_CHARS <= key.length; start += 1) fragments.push(key.slice(start, start + FRAGMENT_CHARS));
  return fragments;
}

describe("a token-endpoint error body that echoes a registered credential (claude-code provider)", () => {
  it.each([0, 1, 20, 100, EXCERPT_CHARS - FRAGMENT_CHARS - 1])(
    "scrubs the credential before the excerpt is cut, at offset %i of the body",
    async (offset) => {
      const key = fabricateKey(48);
      bearerAuthorization(key, "claude-code key-leak test");
      // The credential starts `offset` characters in and straddles the cut at 200 only at offset 183 (183 + 48 > 200); the other offsets end before it (offset 100 ends at 148).
      const body = `${"x".repeat(offset)}${key}${"y".repeat(EXCERPT_CHARS)}`;

      const error = await refreshClaudeCodeOAuthToken("refresh-token-not-under-test", {
        config: OAUTH_CONFIG,
        fetch: (async () =>
          new Response(body, { status: 502, headers: { "content-type": "text/plain" } })) as typeof fetch,
      }).then(
        () => undefined,
        (caught: unknown) => caught as ClaudeCodeTokenEndpointError,
      );

      expect(error?.name).toBe("ClaudeCodeTokenEndpointError");
      const surfaces = `${error?.message}\n${error?.bodyExcerpt}`;
      expect(surfaces).toContain("[REDACTED]");
      for (const fragment of fragmentsOf(key)) expect(surfaces).not.toContain(fragment);
    },
  );
});
