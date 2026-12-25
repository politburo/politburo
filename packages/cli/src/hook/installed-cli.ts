import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { isFileSystemError } from "../state/kept-heartbeat.ts";
import { BARE_CLI, INSTALLED_CLI } from "./shell-word.ts";

/**
 * The version of the copy of the CLI the folder installs, as `cliCommand`
 * takes it, when the folder has one that runs from the path `init`'s allow
 * rules name: a folder with none, or whose copy does not read, names none,
 * and the kit then prints `npx`, as it did before (#288).
 */
export async function installedHere(cwd: string): Promise<{ readonly installedHere?: string }> {
  let text: string;
  try {
    await access(join(cwd, INSTALLED_CLI));
    text = await readFile(join(cwd, "node_modules", "@politburo", "cli", "package.json"), "utf8");
  } catch (error) {
    if (isFileSystemError(error)) return {};
    throw error;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
  return typeof manifest === "object" &&
    manifest !== null &&
    "version" in manifest &&
    typeof manifest.version === "string"
    ? { installedHere: manifest.version }
    : {};
}

/**
 * Whether the first `politburo` on the `PATH` is this very copy, as
 * `cliCommand` takes it: the first file of that name a shell would run
 * resolves to this copy's entry point, which is how a global install links
 * its bin (#354). Another tool's `politburo`, another install of this one,
 * a shim a package manager writes instead of a link, a match in a package's
 * own `node_modules/.bin`, which a runner such as npx puts on the PATH of
 * the process it starts and not of the agent's shell, or a match in a folder
 * the `PATH` names relatively, whose meaning moves with the folder a command
 * runs in, is not this copy, and the kit then prints `npx`.
 */
export async function onPath(given: {
  readonly path: string | undefined;
  readonly main: string;
}): Promise<{ readonly onPath?: "this copy" }> {
  if (given.path === undefined) return {};
  for (const folder of given.path.split(delimiter)) {
    // npx, npm run and pnpm exec put the package's own `node_modules/.bin`
    // first on the PATH of the process they start, and npx's link there
    // resolves to the copy it runs; the agent's shell has no such folder, so
    // a match there says nothing about what it will find (#354).
    if (isPackageBin(folder)) continue;
    const candidate = join(folder, BARE_CLI);
    let found: string;
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      found = await realpath(candidate);
    } catch (error) {
      if (isFileSystemError(error)) continue;
      throw error;
    }
    if (!isAbsolute(folder)) return {};
    let self: string;
    try {
      self = await realpath(given.main);
    } catch (error) {
      if (isFileSystemError(error)) return {};
      throw error;
    }
    return found === self ? { onPath: "this copy" } : {};
  }
  return {};
}

/** Whether a PATH folder is a package's own `node_modules/.bin`, which a runner adds for the process it starts. */
function isPackageBin(folder: string): boolean {
  const trimmed = folder.replace(/[\\/]+$/u, "");
  return basename(trimmed) === ".bin" && basename(dirname(trimmed)) === "node_modules";
}
