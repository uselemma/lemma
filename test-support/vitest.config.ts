import { fileURLToPath } from "node:url";

/**
 * Base vitest config for every TypeScript package, so each one's tests run
 * behind the network guard. A plain object: `vitest` doesn't resolve from the
 * repo root, only from each package.
 */
export default {
  test: {
    setupFiles: [fileURLToPath(new URL("./vitest.setup.ts", import.meta.url))],
  },
};
