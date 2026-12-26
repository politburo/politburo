import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The readme the package ships tells a reader to run Wrangler at the version
// the package pins. Through `npx --package @politburo/host-cloudflare wrangler`
// a package from the registry ends "wrangler: not found" for a reader with no
// Wrangler of their own, since the shrinkwrap keeps Wrangler where npx does
// not look, so the page names `wrangler@<version>`. This keeps that version
// the one the package declares, so the two move together.

const BUILD = import.meta.dirname;
const readme = readFileSync(join(BUILD, "package-readme.md"), "utf8");
const manifest: unknown = JSON.parse(readFileSync(join(BUILD, "..", "..", "package.json"), "utf8"));
const declared = Reflect.get(Reflect.get(Object(manifest), "devDependencies"), "wrangler");

describe("the package's readme", () => {
  it("names Wrangler at the version the host package declares, wherever it runs Wrangler", () => {
    const named = [...readme.matchAll(/wrangler@([^\s`]+)/g)].map((match) => match[1]);

    expect(declared).toMatch(/^\d+\.\d+\.\d+$/);
    // The login, the put and the delete.
    expect(named.length).toBeGreaterThanOrEqual(3);
    expect(named.every((version) => version === declared)).toBe(true);
  });

  it("runs no Wrangler without naming its version", () => {
    const unnamed = [...readme.matchAll(/`[^`\n]*\bwrangler (?:login|secret|deploy|whoami)[^`\n]*`/g)]
      .map((match) => match[0])
      .filter((command) => !command.includes("wrangler@"));
    const fenced = readme
      .split("\n")
      .filter((line) => /^\s*npx\b.*\bwrangler\b/.test(line) && !line.includes("wrangler@"));

    expect([...unnamed, ...fenced]).toEqual([]);
  });
});
