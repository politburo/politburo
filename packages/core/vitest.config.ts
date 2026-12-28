import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    name: "core",
    // Plain Node, as the design requires: it proves the core runs off Cloudflare.
    environment: "node",
    include: ["src/**/*.test.ts", "test-support/**/*.test.ts"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
    // A test through the harness builds a fresh core for every call, so its
    // time grows with its calls; under a full check, beside the other packages'
    // forks, one that takes under a second alone took 5.26 s and failed at
    // Vitest's 5 s default (#530), and a dozen more take 2.5 to 5 s. One bound
    // for the package, as the CLI's (#305), so a test added without its own is
    // not the next to fail; a test that needs more still names its own.
    testTimeout: 30_000,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
