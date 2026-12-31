import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@politburo/core";
import { expect, it, vi } from "vitest";
import { openBrowser } from "./open-browser.ts";

it.runIf(process.platform === "linux")(
  "passes just the link to the desktop, without the CLI credential or a browser override",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "web-desktop-"));
    try {
      vi.stubEnv("PATH", dir);
      vi.stubEnv("POLITBURO_OWNER_TOKEN", "synthetic");
      vi.stubEnv("BROWSER", "unused");
      const link = new Secret(`https://example.invalid/sign-in?token=${"a".repeat(32)}`);
      expect(await openBrowser(link)).toBe(false);
      const launcher = join(dir, "xdg-open");
      writeFileSync(
        launcher,
        `#!/bin/sh
[ "$#" = 1 ] && [ "$1" = "${link.reveal()}" ] && [ -z "$POLITBURO_OWNER_TOKEN" ] && [ -z "$BROWSER" ]
`,
        { mode: 0o700 },
      );
      expect(await openBrowser(link)).toBe(true);
      writeFileSync(launcher, "#!/bin/sh\nexit 1\n");
      expect(await openBrowser(link)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
