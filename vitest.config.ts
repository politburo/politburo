import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    projects: ["packages/core", "tools/check"],
    allowOnly: false,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
