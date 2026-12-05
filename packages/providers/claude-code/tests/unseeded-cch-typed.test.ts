import { describe, expect, it, vi } from "vitest";
import { MemoryAccountStore, StickyAccountPool } from "@kyoli-gam/core";

// Pin the bundled fingerprint version to an UNSEEDED, cch-bearing version
// (< 2.1.183, absent from CCH_SEEDS) so the outbound billing header carries
// the cch placeholder and deterministic stamping stays a no-op.
vi.mock("../src/fingerprint-data", async () => {
  const actual = await import("../src/fingerprint/data.json");
  const real = (actual.default ?? actual) as Record<string, unknown>;
  const patched = { ...real, cc_version: "2.1.180" };
  return { default: patched, claudeCodeFingerprintData: patched };
});

const { createClaudeCodeProvider } = await import("../src");

function cchFromBillingHeader(bodyText: string): string | undefined {
  const parsed = JSON.parse(bodyText) as { system?: Array<{ text?: string }> };
  const billing = parsed.system?.find((block) =>
    typeof block?.text === "string" && block.text.startsWith("x-anthropic-billing-header:")
  )?.text;
  return /cch=([0-9a-f]{5});/.exec(billing ?? "")?.[1];
}

describe("B-W7-98: unseeded CLI versions ship the stable cch placeholder - never a per-request random header", () => {
  it("two outbound requests with an unseeded cc_version carry the identical stable placeholder cch", async () => {
    const store = new MemoryAccountStore();
    await store.create({
      provider: "claude-code",
      kind: "oauth",
      credentials: {
        accessToken: "canary-bw798-access",
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: "canary-bw798-refresh",
      },
    });

    const outboundBodies: string[] = [];
    const provider = createClaudeCodeProvider({
      accounts: new StickyAccountPool(store),
      baseUrl: "https://example.test",
      allowLiveMessages: true,
      usageRefresh: async () => ({ cachedUsageAt: Date.now() }),
      fetch: async (_input, init) => {
        outboundBodies.push(String(init?.body));
        return new Response(JSON.stringify({ id: "msg_ok", type: "message" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    for (const sessionKey of ["session-bw798-a", "session-bw798-b"]) {
      const response = await provider.handleRequest({
        request: new Request("http://127.0.0.1:2021/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-code/claude-sonnet-4-5",
            max_tokens: 32,
            messages: [{ role: "user", content: "canary bw798" }],
          }),
        }),
        route: "/v1/messages",
        sessionKey,
        body: {
          model: "claude-code/claude-sonnet-4-5",
          max_tokens: 32,
          messages: [{ role: "user", content: "canary bw798" }],
        },
        model: "claude-code/claude-sonnet-4-5",
      });
      expect(response.status).toBe(200);
    }

    expect(outboundBodies).toHaveLength(2);
    const first = cchFromBillingHeader(outboundBodies[0] ?? "");
    const second = cchFromBillingHeader(outboundBodies[1] ?? "");

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).toBe("00000");
    expect(second).toBe("00000");
    expect(first).toBe(second);
  });
});
