import { describe, expect, test, afterEach } from "vitest";
import * as mod from "../dist/index.js";
import { setupTestEnv } from "./helpers";

/**
 * opencode v2.4.5 plugin module schema (byte-verified from the shipping binary,
 * PluginModule.loadServer -> schema `gce`):
 *
 *   default: union([{ id: string, effect: function }, { id: string, setup: function }])
 *
 * The loader rejects any module whose default export does not carry a non-empty
 * string id plus an effect or setup function:
 *   "Plugin must export a default definition with an id and an effect or setup
 *    function. (cause: SchemaError(Missing key at [\"default\"]))"
 *
 * The v1.0.4/v1.0.5 distributions dropped the default definition that the
 * production-proven v1.0.1 flat dist exported
 * (`export { ClaudeMultiAuthPlugin, v241Definition as default }`), which is the
 * exact load failure observed in opencode.log under v2.4.5. These tests pin the
 * contract against the BUILT dist (the artifact opencode actually imports via
 * package main `./dist/index.js`).
 *
 * The promise adapter ignores v1-style hooks objects returned from `setup` (only
 * a returned function is treated as cleanup), so the definition's setup must wire
 * the plugin through the ctx domains (integration methods, session hooks).
 */

describe("opencode 2.4.5 plugin default-export schema contract", () => {
  afterEach(async () => {});

  test("the built dist exports a default definition carrying a string id", () => {
    expect(mod.default, "dist/index.js must export a default definition").toBeDefined();
    expect(mod.default).not.toBeNull();
    expect(typeof mod.default).toBe("object");
    expect(typeof (mod.default as { id: unknown }).id).toBe("string");
    expect((mod.default as { id: string }).id.length).toBeGreaterThan(0);
  });

  test("the default definition carries a setup or effect function", () => {
    const definition = mod.default as { id?: unknown; setup?: unknown; effect?: unknown };
    expect(
      typeof definition.setup === "function" || typeof definition.effect === "function",
      "default definition must have a setup or effect function (opencode 2.4.5 schema)",
    ).toBe(true);
  });

  test("the default definition keeps the production-proven v1.0.1 plugin id", () => {
    const definition = mod.default as { id?: unknown };
    expect(definition.id).toBe("anthropic-multi-account");
  });

  test("the v1.0.5 runtime entry point stays exported (named ClaudeMultiAuthPlugin)", () => {
    expect(typeof mod.ClaudeMultiAuthPlugin).toBe("function");
  });
});

describe("default definition setup wires the plugin through ctx domains", () => {
  test("setup registers the OAuth integration method and the request seam hooks", async () => {
    const env = await setupTestEnv();
    try {
      const definition = mod.default as {
        id: string;
        setup: (ctx: unknown) => Promise<unknown>;
      };
      expect(typeof definition.setup).toBe("function");

      const transformed: Array<(editor: unknown) => void> = [];
      const hooks: Array<{ name: string; options?: { providerID?: string } }> = [];

      const stubCtx = {
        integration: {
          transform: async (callback: (editor: unknown) => void) => {
            transformed.push(callback);
          },
        },
        session: {
          hook: async (name: string, _callback: unknown, options?: { providerID?: string }) => {
            hooks.push({ name, options });
          },
        },
      };

      await definition.setup(stubCtx);

      // OAuth connect method registered on the "anthropic" integration.
      expect(transformed.length).toBe(1);
      expect(typeof transformed[0]).toBe("function");

      // Request seam: model.request + http.response hooks on the plugin's provider.
      const hookNames = hooks.map((entry) => entry.name).sort();
      expect(hookNames).toEqual(["http.response", "model.request"]);
      for (const entry of hooks) {
        expect(entry.options?.providerID).toBe("anthropic");
      }
    } finally {
      await env.cleanup();
    }
  });
});
