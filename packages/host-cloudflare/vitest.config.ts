import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const sample = process.env.POLITBURO_PAGE_SAMPLE;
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
          // As a published package's settings will name it (#375); a deployment
          // from source names none, which its own test gives.
          HOST_VERSION: "0.9.1-test.1",
          // Short enough that a test of a hold reaching the limit runs in
          // seconds, and long enough for the release suite's session check,
          // which needs a hold to outlast its wake by a margin (#514). Fake timers cannot stand in: a timer the test's clock
          // fires runs outside the object, which then cannot touch its
          // storage. The default and the bounds are tested without it.
          RECEIVE_HOLD_LIMIT_MS: sample === "hour" ? "300000" : "5000",
          PAGE_SAMPLE: sample === "hour" || sample === "short" ? sample : "",
        },
      },
    }),
  ],
  test: {
    name: "host-cloudflare",
    // The smoke run's steps are tested here too, through the Worker's own
    // fetch; the rest of tools/ runs in Node, by vitest.tools.config.ts.
    include: ["src/**/*.test.ts", "tools/smoke/smoke-run.test.ts", "tools/suite/suite-run.test.ts"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
