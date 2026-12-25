import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installedHere, onPath, startedBy } from "./installed-cli.ts";

/** The version every test gives as this copy's own. */
const VERSION = "1.2.3";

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
  function globalInstall(prefix: string, manifest?: string): { readonly bin: string; readonly main: string } {
    const cli = join(folder, prefix, "lib", "node_modules", "@politburo", "cli");
    mkdirSync(join(cli, "dist"), { recursive: true });
    if (manifest !== undefined) writeFileSync(join(cli, "package.json"), manifest);
    writeFileSync(join(cli, "dist", "main.js"), "");
    chmodSync(join(cli, "dist", "main.js"), 0o755);
    const bin = join(folder, prefix, "bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(join("..", "lib", "node_modules", "@politburo", "cli", "dist", "main.js"), join(bin, "politburo"));
    return { bin, main: join(cli, "dist", "main.js") };
  }

  /** The manifest an install of the package at `version` has, as the build writes it. */
  function manifestOf(version: string, bin: unknown = { politburo: "dist/main.js" }): string {
    return JSON.stringify({ name: "@politburo/cli", version, bin });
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

    expect(await onPath({ path, main: here.main, version: VERSION, startedBy: "a shell" })).toEqual({
      onPath: "this version",
    });
  });

  it("names none when another tool's politburo comes first, or another install of this one", async () => {
    const here = globalInstall("global");
    const other = globalInstall("other");

    expect(
      await onPath({
        path: [stranger("first"), here.bin].join(":"),
        main: here.main,
        version: VERSION,
        startedBy: "a shell",
      }),
    ).toEqual({});
    expect(
      await onPath({ path: [other.bin, here.bin].join(":"), main: here.main, version: VERSION, startedBy: "a shell" }),
    ).toEqual({});
  });

  it("passes over a folder, a file it may not run and a missing folder named politburo, as a shell does", async () => {
    const here = globalInstall("global");
    mkdirSync(join(folder, "dir", "politburo"), { recursive: true });
    mkdirSync(join(folder, "plain"), { recursive: true });
    writeFileSync(join(folder, "plain", "politburo"), "");
    chmodSync(join(folder, "plain", "politburo"), 0o644);
    const path = [join(folder, "dir"), join(folder, "plain"), join(folder, "gone"), here.bin].join(":");

    // Even root may not run a file with no execute bit, so the check holds whoever runs the tests.
    expect(await onPath({ path, main: here.main, version: VERSION, startedBy: "a shell" })).toEqual({
      onPath: "this version",
    });
  });

  it("reads a node_modules/.bin on a shell's own PATH, since the shell runs what it finds there", async () => {
    const here = globalInstall("global");
    const project = globalInstall(join("project", "node_modules", ".pnpm", "older"));
    const projectBin = join(folder, "project", "node_modules", ".bin");
    mkdirSync(projectBin, { recursive: true });
    symlinkSync(project.main, join(projectBin, "politburo"));

    // Another version first: the shell runs it, so this copy is not what a printed `politburo` reaches.
    expect(
      await onPath({ path: [projectBin, here.bin].join(":"), main: here.main, version: VERSION, startedBy: "a shell" }),
    ).toEqual({});
    expect(
      await onPath({
        path: [projectBin, here.bin].join(":"),
        main: project.main,
        version: VERSION,
        startedBy: "a shell",
      }),
    ).toEqual({
      onPath: "this version",
    });
  });

  it("names an install of this same version that comes first, as a global one is when npx runs a copy of its own", async () => {
    // npx's own copy, in its cache, is the one running; the shell's politburo is the global install.
    const npx = globalInstall("npx-cache", manifestOf(VERSION));
    const global = globalInstall("global", manifestOf(VERSION));

    expect(await onPath({ path: global.bin, main: npx.main, version: VERSION, startedBy: "a shell" })).toEqual({
      onPath: "this version",
    });
  });

  it("names none for an install of another version, or a manifest that does not name this package", async () => {
    const npx = globalInstall("npx-cache", manifestOf(VERSION));
    const older = globalInstall("older", manifestOf("1.2.2"));
    const renamed = globalInstall(
      "renamed",
      JSON.stringify({ name: "politburo", version: VERSION, bin: { politburo: "dist/main.js" } }),
    );
    const broken = globalInstall("broken", "{");
    const none = globalInstall("none");

    for (const other of [older, renamed, broken, none]) {
      expect(await onPath({ path: other.bin, main: npx.main, version: VERSION, startedBy: "a shell" })).toEqual({});
    }
  });

  it("names none when the manifest's politburo bin is another file, or the bin is named after the package", async () => {
    const npx = globalInstall("npx-cache", manifestOf(VERSION));
    const elsewhere = globalInstall("elsewhere", manifestOf(VERSION, { politburo: "dist/other.js" }));
    writeFileSync(join(folder, "elsewhere", "lib", "node_modules", "@politburo", "cli", "dist", "other.js"), "");
    // npm names a bin given as a string after the package, so it installs no politburo.
    const unnamed = globalInstall("unnamed", manifestOf(VERSION, "dist/main.js"));
    const otherName = globalInstall("other-name", manifestOf(VERSION, { cli: "dist/main.js" }));
    // A path holding a NUL names no file: realpath would throw an argument error for it.
    const nul = globalInstall("nul", manifestOf(VERSION, { politburo: "dist/\u0000main.js" }));

    for (const other of [elsewhere, unnamed, otherName, nul]) {
      expect(await onPath({ path: other.bin, main: npx.main, version: VERSION, startedBy: "a shell" })).toEqual({});
    }
  });

  it("reads the manifest nearest the bin, as Node finds it, not one further up", async () => {
    const npx = globalInstall("npx-cache", manifestOf(VERSION));
    const global = globalInstall("global", manifestOf(VERSION));
    // A manifest of another package between the bin and the package's own makes the file another package's.
    writeFileSync(
      join(folder, "global", "lib", "node_modules", "@politburo", "cli", "dist", "package.json"),
      JSON.stringify({ type: "module" }),
    );

    expect(await onPath({ path: global.bin, main: npx.main, version: VERSION, startedBy: "a shell" })).toEqual({});
  });

  describe("under a package runner, which puts folders of its own before the shell's PATH", () => {
    /** npm's own folder for node-gyp, which npx and npm run put after their additions and before the PATH they were given. */
    function nodeGypBin(): string {
      return join(folder, "npm", "node_modules", "@npmcli", "run-script", "lib", "node-gyp-bin");
    }
    /** The folders npx puts first, as it does to run a global copy: the global bin, then each node_modules/.bin up from the folder. */
    function npxAdds(global: string): readonly string[] {
      return [global, join(folder, "work", "node_modules", ".bin"), join(folder, "node_modules", ".bin"), nodeGypBin()];
    }

    it("reads only what follows npm's node-gyp-bin, so the global bin npx puts first names none", async () => {
      const here = globalInstall("global");
      const runner = "a package runner";

      // The shell finds no politburo, or another tool's first: the global copy npx ran is not what a printed one reaches.
      expect(
        await onPath({
          path: [...npxAdds(here.bin), join(folder, "empty")].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({});
      expect(
        await onPath({
          path: [...npxAdds(here.bin), stranger("first"), here.bin].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({});
      // The shell's own PATH has this copy first, after npx's additions: it is found.
      expect(
        await onPath({
          path: [...npxAdds(here.bin), here.bin].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({
        onPath: "this version",
      });
      expect(
        await onPath({
          path: [...npxAdds(here.bin).slice(0, -1), `${nodeGypBin()}/`, here.bin].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({
        onPath: "this version",
      });
    });

    it("names none when another tool's comes first after a later mark", async () => {
      const here = globalInstall("global");
      const path = [
        ...npxAdds(here.bin),
        here.bin,
        stranger("between"),
        nodeGypBin(),
        stranger("first"),
        here.bin,
      ].join(":");

      expect(await onPath({ path, main: here.main, version: VERSION, startedBy: "a package runner" })).toEqual({});
    });

    it("names this copy only when it comes first after every node-gyp-bin, since the shell's own PATH may hold a runner's mark", async () => {
      const here = globalInstall("global");
      const runner = "a package runner";
      // A harness started by npm run: its shell's PATH holds the repository's node_modules/.bin and npm's mark, then the shell's own folders.
      const harness = (repositoryBin: string): readonly string[] => [repositoryBin, nodeGypBin(), here.bin];

      // The repository holds another tool's politburo, which the harness's shell runs first: plain politburo would run it.
      expect(
        await onPath({
          path: [...npxAdds(here.bin), ...harness(stranger("repository"))].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({});
      // The repository holds none: this copy is first after either mark.
      expect(
        await onPath({
          path: [...npxAdds(here.bin), ...harness(join(folder, "empty"))].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({ onPath: "this version" });
    });

    it("reads the whole PATH too, since a harness started by a runner may run this copy by its path with the runner's variables", async () => {
      const here = globalInstall("global");
      const runner = "a package runner";
      // No npx: the harness's own shell, which npm run started, with the repository's node_modules/.bin first.
      expect(
        await onPath({
          path: [stranger("repository"), nodeGypBin(), here.bin].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({});
      expect(
        await onPath({
          path: [join(folder, "empty"), nodeGypBin(), here.bin].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: runner,
        }),
      ).toEqual({ onPath: "this version" });
    });

    it("names none when the runner left no node-gyp-bin, whatever comes first", async () => {
      const here = globalInstall("global");

      expect(
        await onPath({ path: here.bin, main: here.main, version: VERSION, startedBy: "a package runner" }),
      ).toEqual({});
      expect(await onPath({ path: here.bin, main: here.main, version: VERSION, startedBy: "a shell" })).toEqual({
        onPath: "this version",
      });
    });
  });

  it("takes a package runner from what npm, pnpm and yarn set, and a shell otherwise", () => {
    expect(startedBy({ npm_command: "exec" })).toBe("a package runner");
    expect(startedBy({ npm_config_user_agent: "pnpm/10.0.0 npm/? node/v22.21.0 linux x64" })).toBe("a package runner");
    expect(startedBy({ PATH: "/usr/bin" })).toBe("a shell");
  });

  it("names none when the first politburo is in a folder the PATH names relatively, or there is no PATH", async () => {
    const here = globalInstall("global");
    const cwd = process.cwd();
    process.chdir(folder);
    try {
      expect(
        await onPath({
          path: [join("global", "bin"), here.bin].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: "a shell",
        }),
      ).toEqual({});
    } finally {
      process.chdir(cwd);
    }
    expect(await onPath({ path: undefined, main: here.main, version: VERSION, startedBy: "a shell" })).toEqual({});
    expect(await onPath({ path: "", main: here.main, version: VERSION, startedBy: "a shell" })).toEqual({});
  });

  it("ends at a folder the PATH names relatively before reading it, since after a cd it may hold a politburo", async () => {
    const here = globalInstall("global");
    const cwd = process.cwd();
    process.chdir(folder);
    try {
      expect(
        await onPath({
          path: ["no-such-folder", here.bin].join(":"),
          main: here.main,
          version: VERSION,
          startedBy: "a shell",
        }),
      ).toEqual({});
      expect(
        await onPath({ path: [":", here.bin].join(""), main: here.main, version: VERSION, startedBy: "a shell" }),
      ).toEqual({});
    } finally {
      process.chdir(cwd);
    }
    // A relative folder after the copy found does not count, since the shell never reaches it.
    expect(
      await onPath({
        path: [here.bin, "no-such-folder"].join(":"),
        main: here.main,
        version: VERSION,
        startedBy: "a shell",
      }),
    ).toEqual({
      onPath: "this version",
    });
  });

  it("reads a folder as the shell names it, following a link before a .. as the shell does", async () => {
    const here = globalInstall("base");
    // base/link leads to other/deep, so base/link/../bin is other/bin to the shell, and base/bin only once the .. is taken first.
    mkdirSync(join(folder, "other", "deep"), { recursive: true });
    symlinkSync(join(folder, "other", "deep"), join(folder, "base", "link"));
    const otherBin = join(folder, "other", "bin");
    mkdirSync(otherBin);
    writeFileSync(join(otherBin, "politburo"), "#!/bin/sh\n");
    chmodSync(join(otherBin, "politburo"), 0o755);
    const path = `${folder}/base/link/../bin`;

    expect(await onPath({ path, main: here.main, version: VERSION, startedBy: "a shell" })).toEqual({});
    rmSync(otherBin, { recursive: true });
    symlinkSync(here.bin, otherBin);
    expect(await onPath({ path, main: here.main, version: VERSION, startedBy: "a shell" })).toEqual({
      onPath: "this version",
    });
  });
});
