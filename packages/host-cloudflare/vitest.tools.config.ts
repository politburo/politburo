import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  // The host's tools run in Node, not in the Workers runtime: the deploy
  // configuration, the package's build and the smoke run, which the tests
  // drive against the Worker run locally by Wrangler, over real HTTP on the
  // loopback interface.
  test: {
    name: "host-cloudflare-tools",
    environment: "node",
    include: ["tools/**/*.test.ts"],
    // Runs in the Workers runtime, by vitest.config.ts.
    exclude: ["tools/smoke/smoke-run.test.ts", "tools/suite/suite-run.test.ts"],
    allowOnly: false,
    // Some tests start processes, a git repository and its commits among
    // them, which Vitest's five-second default leaves little room for on a
    // slow runner, as the CLI's tests found (#305): the same bound as the CLI's.
    testTimeout: 30_000,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
