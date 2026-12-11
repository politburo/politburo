import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    name: "core",
    // Plain Node, as the design requires: it proves the core runs off Cloudflare.
    environment: "node",
    include: ["src/**/*.test.ts", "test-support/**/*.test.ts"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
