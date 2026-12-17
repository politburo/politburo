import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  // Tests run inside the Workers runtime, against real Durable Objects with
  // their built-in SQLite, configured by wrangler.jsonc. No account and no
  // network: Miniflare runs the runtime locally.
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    name: "host-cloudflare",
    include: ["src/**/*.test.ts"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
