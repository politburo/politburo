import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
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
 * Whether the first `politburo` on the agent's shell's `PATH` runs this
 * version of this package, as `cliCommand` takes it: the first file of that
 * name a shell would run resolves to this copy's entry point, which is how a
 * global install links its bin (#354), or to the bin of another install of
 * `@politburo/cli` at this same version, as a global install is when npx runs
 * a copy of its own (#373). Another tool's `politburo`, an install of another
 * version, or a shim a package manager writes instead of a link is not it,
 * and the kit then prints `npx`. Nothing is started to find out: the
 * package's manifest is read, nearest above the file found, as Node finds it. It prints `npx` too where a folder the `PATH`
 * names relatively, an empty entry included, comes before this copy, since
 * such a folder's meaning moves with the folder a command runs in, whatever
 * it holds now.
 *
 * A package runner hands the process it starts a `PATH` the shell never sees:
 * npx puts npm's global bin first when it runs a global copy, then each
 * `node_modules/.bin` up from the folder, then npm's own `node-gyp-bin`, and
 * only then the `PATH` it was given. The shell's `PATH` is what follows one of
 * the `node-gyp-bin` folders, but not always the last: a shell that a package
 * runner started, as `npm run` starts a harness, holds that runner's folders
 * and mark too. The CLI cannot tell which mark is the shell's, so under a
 * runner it reads what follows each mark, and the whole `PATH` too, since a
 * harness's shell passes on the variables that say a runner started it, and
 * names this copy only when it comes first in every reading; a runner that
 * leaves no mark gives no `PATH` to read, which names none. A shell's own
 * `PATH` is read whole, a `node_modules/.bin` on it included, since the shell
 * runs what it finds there. A relative folder ends the search where it stands,
 * before what it holds is read, and a folder is searched as the shell names
 * it, `..` included, never normalised first, since the shell follows a link
 * before it takes a `..`.
 */
export async function onPath(given: {
  readonly path: string | undefined;
  readonly main: string;
  /** This copy's own version, which another install must have to be named. */
  readonly version: string;
  readonly startedBy: StartedBy;
}): Promise<{ readonly onPath?: "this version" }> {
  const readings = shellPaths(given);
  if (readings.length === 0) return {};
  for (const folders of readings) {
    if (!(await firstIsThisVersion(folders, given))) return {};
  }
  return { onPath: "this version" };
}

/** Whether the first `politburo` a shell would find in `folders` is this copy or an install of this version. */
async function firstIsThisVersion(
  folders: readonly string[],
  given: { readonly main: string; readonly version: string },
): Promise<boolean> {
  for (const folder of folders) {
    // A folder the PATH names relatively means another folder after a cd, whatever it holds now, so it ends the search before it is read.
    if (!isAbsolute(folder)) return false;
    // Not path.join, which removes `..` before the shell would follow a link the folder passes through.
    const candidate = folder.endsWith("/") ? `${folder}${BARE_CLI}` : `${folder}/${BARE_CLI}`;
    let found: string;
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      found = await realpath(candidate);
    } catch (error) {
      if (isFileSystemError(error)) continue;
      throw error;
    }
    let self: string;
    try {
      self = await realpath(given.main);
    } catch (error) {
      if (isFileSystemError(error)) return false;
      throw error;
    }
    return found === self || (await isBinOf(found, given.version));
  }
  return false;
}

const PACKAGE = "@politburo/cli";

/**
 * Whether `found`, a real path, is the `politburo` bin of an install of this
 * package at `version`: the nearest manifest above it names the package and
 * the version, and its bin resolves to `found`. A manifest that does not read
 * names none.
 */
async function isBinOf(found: string, version: string): Promise<boolean> {
  for (let folder = dirname(found); ; folder = dirname(folder)) {
    let text: string | undefined;
    try {
      text = await readFile(join(folder, "package.json"), "utf8");
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
    }
    if (text !== undefined) return await manifestRuns({ text, folder, found, version });
    if (dirname(folder) === folder) return false;
  }
}

/** Whether the manifest `text`, in `folder`, is this package at `version` with `found` as its `politburo` bin. */
async function manifestRuns(given: {
  readonly text: string;
  readonly folder: string;
  readonly found: string;
  readonly version: string;
}): Promise<boolean> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(given.text);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (typeof manifest !== "object" || manifest === null) return false;
  if (!("name" in manifest) || manifest.name !== PACKAGE) return false;
  if (!("version" in manifest) || manifest.version !== given.version) return false;
  if (!("bin" in manifest)) return false;
  const bin = binEntry(manifest.bin);
  if (bin === undefined) return false;
  try {
    return (await realpath(resolve(given.folder, bin))) === given.found;
  } catch (error) {
    if (isFileSystemError(error)) return false;
    throw error;
  }
}

/**
 * The manifest's `politburo` bin, from a bin object; a string bin is named
 * after the package, not `politburo`. A path holding a NUL names no file, and
 * `realpath` would refuse it with an argument error, not a file system's, so
 * it is no bin.
 */
function binEntry(bin: unknown): string | undefined {
  if (typeof bin !== "object" || bin === null || !Object.hasOwn(bin, "politburo")) return undefined;
  const entry: unknown = Object.getOwnPropertyDescriptor(bin, "politburo")?.value;
  return typeof entry === "string" && !entry.includes("\0") ? entry : undefined;
}

/** What started the CLI: a person's or an agent's shell, or a package runner such as npx, which changes the `PATH` it hands on. */
export type StartedBy = "a shell" | "a package runner";

/**
 * What started the CLI, from what npm, pnpm and yarn set for each process they
 * start. Every process below one inherits them, so a CLI a harness's shell
 * runs by its path counts as started by a runner when a runner started that
 * harness, which is why `onPath` reads the whole `PATH` under a runner too.
 */
export function startedBy(env: Readonly<Record<string, string | undefined>>): StartedBy {
  return env.npm_command !== undefined || env.npm_config_user_agent !== undefined ? "a package runner" : "a shell";
}

/**
 * Each reading of the shell's own `PATH`: the whole of it from a shell, and
 * under a package runner the whole of it and what follows each `node-gyp-bin`
 * folder, any of which may be the shell's; none when there is no `PATH`, or a
 * runner left no mark.
 */
function shellPaths(given: {
  readonly path: string | undefined;
  readonly startedBy: StartedBy;
}): readonly (readonly string[])[] {
  if (given.path === undefined) return [];
  const folders = given.path.split(delimiter);
  if (given.startedBy === "a shell") return [folders];
  const afterMarks = folders.flatMap((folder, index) =>
    basename(folder) === "node-gyp-bin" ? [folders.slice(index + 1)] : [],
  );
  // A shell a runner started passes on the runner's variables, so a harness started by npm run that calls this copy by its path reads as a runner here, while its PATH is the shell's own: the whole PATH is one more reading.
  return afterMarks.length === 0 ? [] : [folders, ...afterMarks];
}
