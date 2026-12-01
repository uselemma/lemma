import { defineConfig, mergeConfig } from "vitest/config";
import base from "../../../test-support/vitest.config";

export default mergeConfig(
  base,
  defineConfig({
    test: {
      globals: true,
      setupFiles: ["./vitest.setup.ts"],
      restoreMocks: true,
      coverage: {
        provider: "v8",
        include: [
          "src/client.ts",
          "src/experiment-mode.ts",
          "src/debug-mode.ts",
        ],
        exclude: ["**/*.test.ts", "**/*.config.ts"],
        thresholds: {
          statements: 100,
          branches: 96,
          functions: 100,
          lines: 100,
        },
      },
    },
  }),
);
