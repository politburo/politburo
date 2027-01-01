import type { PlaywrightTestConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4173";
const config: PlaywrightTestConfig = {
  testDir: ".",
  testMatch: "*.spec.ts",
  forbidOnly: true,
  outputDir: "../../../test-results/gallery",
  use: { baseURL, viewport: { width: 390, height: 844 } },
  webServer: [
    {
      command: "pnpm --filter @politburo/host-cloudflare gallery",
      cwd: "../../..",
      url: baseURL,
      reuseExistingServer: false,
    },
    {
      command:
        "pnpm --filter @politburo/host-cloudflare exec wrangler dev --local --port 4174 --log-level error --var OWNER_PERSON_ID:browser-test --var OWNER_TOKEN:browser-test-only-synthetic-owner-12345 --var DEPLOYMENT_SECRET:browser-test-only-synthetic-secret-67890",
      cwd: "../../..",
      url: "http://127.0.0.1:4174",
      reuseExistingServer: false,
      timeout: 120000,
    },
    {
      command:
        "pnpm --filter @politburo/host-cloudflare exec wrangler dev --local --port 4175 --inspector-port 9231 --persist-to .wrangler/web-origin --var WEB_ORIGIN:http://localhost:4175 --log-level error --var OWNER_PERSON_ID:browser-test --var OWNER_TOKEN:browser-test-only-synthetic-owner-12345 --var DEPLOYMENT_SECRET:browser-test-only-synthetic-secret-67890",
      cwd: "../../..",
      port: 4175,
      reuseExistingServer: false,
      timeout: 120000,
    },
  ],
};

export default config;
