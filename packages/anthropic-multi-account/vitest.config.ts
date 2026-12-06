import { defineConfig, mergeConfig } from "vitest/config";
import rootConfig from "../../vitest.config.ts";

// Vitest finds the repo-root vitest.config.ts by walking up from this package
// directory; that is what resolves the `@kyoli-gam/*` source aliases (the
// package has no `@kyoli-gam` entry in its own node_modules). Once this file
// exists it takes precedence over the root one, so it merges the root config to
// keep those aliases - module resolution is unchanged - and only adds the setup
// file below. The import carries its `.ts` extension so Vite's native config
// loader can resolve it without printing its configLoader deprecation warning.
export default mergeConfig(
  rootConfig,
  defineConfig({
    test: {
      setupFiles: ["./tests/setup/no-real-claude-capture.ts"],
    },
  }),
);
