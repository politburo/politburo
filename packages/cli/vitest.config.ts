import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    name: "cli",
    // Plain Node: the commands run in-process against a server on the
    // loopback, and one test runs the entry point as its own process.
    environment: "node",
    include: ["src/**/*.test.ts", "tools/**/*.test.ts"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
