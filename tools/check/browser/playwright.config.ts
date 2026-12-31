import type { PlaywrightTestConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4173";
const config: PlaywrightTestConfig = {
  testDir: ".",
  testMatch: "*.spec.ts",
  forbidOnly: true,
  outputDir: "../../../test-results/gallery",
  use: { baseURL, viewport: { width: 390, height: 844 } },
  webServer: {
    command: "pnpm --filter @politburo/host-cloudflare gallery",
    cwd: "../../..",
    url: baseURL,
    reuseExistingServer: false,
  },
};

export default config;
