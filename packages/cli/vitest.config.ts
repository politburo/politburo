import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    name: "cli",
    // Plain Node: the commands run in-process against a server on the
    // loopback, and one test runs the entry point as its own process.
    environment: "node",
    include: ["src/**/*.test.ts", "tools/**/*.test.ts"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
    // Most tests run the CLI in-process against a loopback server, which loads
    // the core afresh for every request it serves, so a test's time grows with
    // its calls to the server; a spawned CLI also starts Node and strips the
    // types again. Five such tests took 5 to 9 s on a slow runner and failed at
    // Vitest's 5 s default (#305). One bound for the package, rather than one per test, so a
    // test added without its own is not the next to fail; a test that needs
    // more still names its own.
    testTimeout: 30_000,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
