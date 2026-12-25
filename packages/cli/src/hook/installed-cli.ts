import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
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
 * a shim a package manager writes instead of a link, or a match in a folder
 * the `PATH` names relatively, whose meaning moves with the folder a command
 * runs in, is not this copy, and the kit then prints `npx`.
 */
export async function onPath(given: {
  readonly path: string | undefined;
  readonly main: string;
}): Promise<{ readonly onPath?: "this copy" }> {
  if (given.path === undefined) return {};
  for (const folder of given.path.split(delimiter)) {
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
