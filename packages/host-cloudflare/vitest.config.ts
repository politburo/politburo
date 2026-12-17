import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  // Tests run inside the Workers runtime, against real Durable Objects with
  // their built-in SQLite, configured by wrangler.jsonc. No account and no
  // network: Miniflare runs the runtime locally.
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Values for the tests alone. A deployment sets its own, as secrets
      // and settings of the Worker; the repository holds none.
      miniflare: {
        bindings: {
          OWNER_TOKEN: "test-owner-token-for-tests-only-0001",
          OWNER_PERSON_ID: "test-owner-person-7f3",
          DEPLOYMENT_SECRET: "test-deployment-secret-for-tests-only",
        },
      },
    }),
  ],
  test: {
    name: "host-cloudflare",
    include: ["src/**/*.test.ts"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
