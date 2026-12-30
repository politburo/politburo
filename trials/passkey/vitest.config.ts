import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: { name: "trial-passkey", include: ["src/**/*.test.ts"], allowOnly: false },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
