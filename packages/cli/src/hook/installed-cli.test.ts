import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installedHere } from "./installed-cli.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "politburo-installed-"));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** Lays out an install as a package manager does: the package's folder, and its bin linked in `.bin`. */
function install(manifest: string, given: { readonly bin: boolean } = { bin: true }): void {
  const cli = join(folder, "node_modules", "@politburo", "cli");
  mkdirSync(join(cli, "dist"), { recursive: true });
  writeFileSync(join(cli, "package.json"), manifest);
  writeFileSync(join(cli, "dist", "main.js"), "");
  chmodSync(join(cli, "dist", "main.js"), 0o755);
  if (!given.bin) return;
  mkdirSync(join(folder, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join("..", "@politburo", "cli", "dist", "main.js"), join(folder, "node_modules", ".bin", "politburo"));
}

describe("installedHere", () => {
  it("names the version of the copy installed in the folder", async () => {
    install(JSON.stringify({ name: "@politburo/cli", version: "2.0.1" }));

    expect(await installedHere(folder)).toEqual({ installedHere: "2.0.1" });
  });

  it("names none for a folder with no install, or a package with no bin linked where the rules name it", async () => {
    expect(await installedHere(folder)).toEqual({});
    install(JSON.stringify({ version: "2.0.1" }), { bin: false });
    expect(await installedHere(folder)).toEqual({});
  });

  it("names none for a manifest that does not read or names no version", async () => {
    for (const manifest of [
      "{ not json",
      JSON.stringify({ version: 2 }),
      JSON.stringify(null),
      JSON.stringify("2.0.1"),
    ]) {
      rmSync(join(folder, "node_modules"), { recursive: true, force: true });
      install(manifest);
      expect(await installedHere(folder)).toEqual({});
    }
  });
});
