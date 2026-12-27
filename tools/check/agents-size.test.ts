import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The root's AGENTS.md is loaded whole into every session that works here, so it keeps
 * what every change needs and no more, and a package's own file holds what only that
 * package needs (#428). The core's and the CLI's files have bounds of their own, so they
 * do not grow back to what the root was.
 */
const BOUNDS: Readonly<Record<string, number>> = {
  "AGENTS.md": 40 * 1024,
  "packages/core/AGENTS.md": 50 * 1024,
  "packages/cli/AGENTS.md": 50 * 1024,
};

const repository = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("each bounded AGENTS.md", () => {
  for (const [path, bound] of Object.entries(BOUNDS)) {
    it(`${path} is ${bound} bytes or less`, () => {
      expect(statSync(join(repository, path)).size).toBeLessThanOrEqual(bound);
    });
  }
});
