import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    name: "web",
    // Plain Node: pages render to text on the server, and no test needs a
    // platform. The transform reads `jsxImportSource` from tsconfig.json, so
    // `.tsx` renders with Hono's JSX, an exception to running source directly.
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // A focused test would silently skip the rest of the suite.
    allowOnly: false,
  },
});

// Vitest reads the default export, so biome.json allows one in config files.
export default config;
