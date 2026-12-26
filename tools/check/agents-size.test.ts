import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The root's AGENTS.md is loaded whole into every session that works here, so it keeps
 * what every change needs and no more (#428). What one package alone needs goes in that
 * package's own AGENTS.md.
 */
const AGENTS_MAX_BYTES = 40 * 1024;

const repository = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("the root's AGENTS.md", () => {
  it(`is ${AGENTS_MAX_BYTES} bytes or less`, () => {
    expect(statSync(join(repository, "AGENTS.md")).size).toBeLessThanOrEqual(AGENTS_MAX_BYTES);
  });
});
