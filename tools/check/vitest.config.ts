import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    name: "check",
    environment: "node",
    include: ["*.test.ts"],
    allowOnly: false,
    // Many tests here start Biome, enola or git in a fresh folder, which a
    // busy CI runner can make slow, as the other packages found (#530).
    testTimeout: 30_000,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
