import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

// Merges the app's Vite config rather than restating its plugins, so the React
// Compiler preset the app ships with also compiles the code under test.
export default defineConfig(async (env) =>
  mergeConfig(await viteConfig(env), {
    resolve: {
      // The diff library's store, as the app bundles it: Node's resolution takes
      // its development build; as published, its effect cleanups differ.
      alias: [
        {
          find: /^reactivity-store$/,
          replacement: "reactivity-store/dist/esm/index.mjs",
        },
      ],
    },
    test: {
      include: ["src/test/**/*.test.{ts,tsx}"],
      environment: "jsdom",
      setupFiles: ["./src/test/setup.ts"],
      globals: false,
      // Calls reset per test; suites re-apply implementations in beforeEach.
      clearMocks: true,
      // Inlined so that its import of the store goes through the alias above.
      server: { deps: { inline: ["@git-diff-view/react"] } },
      // Pre-bundles only the phosphor barrel, which costs ~7 s of cold import
      // per test file on Windows (local A/B: full suite 616 -> 334 s); adding
      // @base-ui/react measured slower, so it stays out.
      deps: {
        optimizer: {
          client: { enabled: true, include: ["@phosphor-icons/react"] },
        },
      },
    },
  }),
);
