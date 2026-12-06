import { defineConfig, mergeConfig } from "vitest/config";
import rootConfig from "../../vitest.config";

export default mergeConfig(
  rootConfig,
  defineConfig({
    test: {
      setupFiles: ["./tests/setup/no-real-claude-capture.ts"],
    },
  }),
);
