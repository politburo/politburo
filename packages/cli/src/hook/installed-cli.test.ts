import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installedHere, onPath } from "./installed-cli.ts";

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

describe("onPath", () => {
  /** A global install as npm lays one out: the package under `lib`, its bin linked in `bin`. */
  function globalInstall(prefix: string): { readonly bin: string; readonly main: string } {
    const cli = join(folder, prefix, "lib", "node_modules", "@politburo", "cli");
    mkdirSync(join(cli, "dist"), { recursive: true });
    writeFileSync(join(cli, "dist", "main.js"), "");
    chmodSync(join(cli, "dist", "main.js"), 0o755);
    const bin = join(folder, prefix, "bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(join("..", "lib", "node_modules", "@politburo", "cli", "dist", "main.js"), join(bin, "politburo"));
    return { bin, main: join(cli, "dist", "main.js") };
  }

  /** Another tool's executable named politburo, in a folder of its own. */
  function stranger(name: string): string {
    const bin = join(folder, name);
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "politburo"), "#!/bin/sh\n");
    chmodSync(join(bin, "politburo"), 0o755);
    return bin;
  }

  it("names this copy when the first politburo on the PATH is it", async () => {
    const here = globalInstall("global");
    const path = [join(folder, "empty"), here.bin, stranger("later")].join(":");

    expect(await onPath({ path, main: here.main })).toEqual({ onPath: "this copy" });
  });

  it("names none when another tool's politburo comes first, or another install of this one", async () => {
    const here = globalInstall("global");
    const other = globalInstall("other");

    expect(await onPath({ path: [stranger("first"), here.bin].join(":"), main: here.main })).toEqual({});
    expect(await onPath({ path: [other.bin, here.bin].join(":"), main: here.main })).toEqual({});
  });

  it("passes over a folder, a file it may not run and a missing folder named politburo, as a shell does", async () => {
    const here = globalInstall("global");
    mkdirSync(join(folder, "dir", "politburo"), { recursive: true });
    mkdirSync(join(folder, "plain"), { recursive: true });
    writeFileSync(join(folder, "plain", "politburo"), "");
    chmodSync(join(folder, "plain", "politburo"), 0o644);
    const path = [join(folder, "dir"), join(folder, "plain"), join(folder, "gone"), here.bin].join(":");

    // Even root may not run a file with no execute bit, so the check holds whoever runs the tests.
    expect(await onPath({ path, main: here.main })).toEqual({ onPath: "this copy" });
  });

  it("passes over a package's own node_modules/.bin, which npx puts first for the copy it runs", async () => {
    // As npx lays out its cache: the package under the entry's node_modules, its bin linked in node_modules/.bin.
    const entry = join(folder, "_npx", "0123abcd", "node_modules");
    const cli = join(entry, "@politburo", "cli");
    mkdirSync(join(cli, "dist"), { recursive: true });
    writeFileSync(join(cli, "dist", "main.js"), "");
    chmodSync(join(cli, "dist", "main.js"), 0o755);
    mkdirSync(join(entry, ".bin"), { recursive: true });
    symlinkSync(join("..", "@politburo", "cli", "dist", "main.js"), join(entry, ".bin", "politburo"));
    const main = join(cli, "dist", "main.js");

    expect(await onPath({ path: join(entry, ".bin"), main })).toEqual({});
    expect(await onPath({ path: `${join(entry, ".bin")}/`, main })).toEqual({});
    // Passed over, not taken as the first: a global install of this very copy after it is still found.
    const here = globalInstall("global");
    expect(await onPath({ path: [join(entry, ".bin"), here.bin].join(":"), main: here.main })).toEqual({
      onPath: "this copy",
    });
  });

  it("names none when the first politburo is in a folder the PATH names relatively, or there is no PATH", async () => {
    const here = globalInstall("global");
    const cwd = process.cwd();
    process.chdir(folder);
    try {
      expect(await onPath({ path: [join("global", "bin"), here.bin].join(":"), main: here.main })).toEqual({});
    } finally {
      process.chdir(cwd);
    }
    expect(await onPath({ path: undefined, main: here.main })).toEqual({});
    expect(await onPath({ path: "", main: here.main })).toEqual({});
  });
});
