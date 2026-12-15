import { describe, expect, test, vi } from "vitest";
import * as sourceModule from "../src/index";
import { INTEGRATION_ID, METHOD_ID } from "../src/v241/integration-registration";
import type { IntegrationEditor, OAuthMethodRegistration } from "../src/v241/types";
import { createV241Ctx, setupTestEnv } from "./helpers";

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
 * The built bundles of v1.0.0 and v1.0.1 export the default definition
 * (`export { ClaudeMultiAuthPlugin, v241Definition as default }`); the bundles of
 * v1.0.2 through v1.0.5 export only `ClaudeMultiAuthPlugin`, which is the exact load
 * failure observed in opencode.log under v2.4.5; v1.0.6 exports the default again.
 *
 * The promise adapter ignores v1-style hooks objects returned from `setup` (only
 * a returned function is treated as cleanup), so the definition's setup must wire
 * the plugin through the ctx domains (integration methods, session hooks).
 *
 * Two planes are pinned:
 *  - the SOURCE module (always present, typechecked): the loader-contract
 *    assertions;
 *  - ONE assertion block against the BUILT bundle (the artifact opencode actually
 *    imports via package main `./dist/index.js`), because the original break was
 *    in the shipped bundle. The bundle is resolved at runtime so `tsc` does not
 *    need it; a missing bundle fails loudly (see loadBundle).
 */

interface PluginDefinition {
  id: string;
  setup: (ctx: unknown) => Promise<unknown>;
}

const BUNDLE_URL = new URL("../dist/index.js", import.meta.url).href;

async function loadBundle(url: string): Promise<Record<string, unknown>> {
  try {
    return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  } catch (cause) {
    throw new Error(
      `The built bundle could not be loaded from ${url}. `
        + "Run the package build first (`pnpm --filter opencode-anthropic-multi-account build`, "
        + "or `pnpm turbo run test --filter=opencode-anthropic-multi-account`, which builds before testing).",
      { cause },
    );
  }
}

describe("opencode 2.4.5 plugin default-export schema contract (source module)", () => {
  test("the module exports a default definition carrying a string id", () => {
    const definition = sourceModule.default as unknown as { id: unknown } | undefined;
    expect(definition, "src/index.ts must export a default definition").toBeDefined();
    expect(definition).not.toBeNull();
    expect(typeof definition).toBe("object");
    expect(typeof definition?.id).toBe("string");
    expect((definition?.id as string).length).toBeGreaterThan(0);
  });

  test("the default definition carries a setup or effect function", () => {
    const definition = sourceModule.default as unknown as { setup?: unknown; effect?: unknown };
    expect(
      typeof definition.setup === "function" || typeof definition.effect === "function",
      "default definition must have a setup or effect function (opencode 2.4.5 schema)",
    ).toBe(true);
  });

  test("the default definition keeps the previously shipped plugin id", () => {
    const definition = sourceModule.default as unknown as { id?: unknown };
    expect(definition.id).toBe("anthropic-multi-account");
  });

  test("the pre-2.4 runtime entry point stays exported (named ClaudeMultiAuthPlugin)", () => {
    expect(typeof sourceModule.ClaudeMultiAuthPlugin).toBe("function");
  });
});

describe("default definition setup wires the plugin through ctx domains (source module)", () => {
  test("setup registers the OAuth integration method and the request seam hooks", async () => {
    const env = await setupTestEnv();
    try {
      const definition = sourceModule.default as unknown as PluginDefinition;
      const { ctx, integrationTransformCbs, sessionHookCalls } = createV241Ctx();

      await definition.setup(ctx);

      expect(integrationTransformCbs).toHaveLength(1);
      const hookNames = sessionHookCalls.map((entry) => entry.name).sort();
      expect(hookNames).toEqual(["http.response", "model.request"]);
      // No providerID filter (AzDO #3125): the host's registration filter is
      // exact equality, so serving the anthropic-* instance ids requires the
      // hooks to receive every provider's event and gate the ids themselves.
      for (const entry of sessionHookCalls) {
        expect(entry.options).toBeUndefined();
      }
    } finally {
      await env.cleanup();
    }
  });
});

describe("built bundle (dist/index.js) carries the loader contract", () => {
  test("default definition has a string id plus a setup function, and setup registers the OAuth method through the transform callback", async () => {
    const bundle = await loadBundle(BUNDLE_URL);
    const definition = bundle.default as PluginDefinition | undefined;
    expect(definition, "dist/index.js must export a default definition").toBeDefined();
    expect(typeof definition?.id).toBe("string");
    expect(definition?.id).toBe("anthropic-multi-account");
    expect(typeof definition?.setup).toBe("function");
    expect(typeof bundle.ClaudeMultiAuthPlugin).toBe("function");

    const env = await setupTestEnv();
    try {
      const { ctx, integrationTransformCbs, sessionHookCalls } = createV241Ctx();
      await definition!.setup(ctx);

      expect(integrationTransformCbs).toHaveLength(1);
      expect(sessionHookCalls.map((entry) => entry.name).sort()).toEqual(["http.response", "model.request"]);

      // Invoke the registered callback: the registration only exists once the host runs it.
      const editor = {
        method: { update: vi.fn(), remove: vi.fn(), list: vi.fn(() => []) },
      } satisfies IntegrationEditor;
      integrationTransformCbs[0]!(editor);

      expect(editor.method.update).toHaveBeenCalledTimes(1);
      const registration = editor.method.update.mock.calls[0]![0] as OAuthMethodRegistration;
      expect(registration.integrationID).toBe(INTEGRATION_ID);
      expect(registration.method.id).toBe(METHOD_ID);
      expect(registration.integrationID).toBe("anthropic");
      expect(registration.method.id).toBe("claude-multi-auth");
    } finally {
      await env.cleanup();
    }
  });

  test("a missing bundle fails with an actionable build instruction instead of skipping", async () => {
    const missing = new URL("../dist/does-not-exist.js", import.meta.url).href;
    await expect(loadBundle(missing)).rejects.toThrow(/Run the package build first/);
  });
});
