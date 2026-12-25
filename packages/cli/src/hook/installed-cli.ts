import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join } from "node:path";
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
 * Whether the first `politburo` on the agent's shell's `PATH` is this very
 * copy, as `cliCommand` takes it: the first file of that name a shell would
 * run resolves to this copy's entry point, which is how a global install
 * links its bin (#354). Another tool's `politburo`, another install of this
 * one, a shim a package manager writes instead of a link, or a match in a
 * folder the `PATH` names relatively, whose meaning moves with the folder a
 * command runs in, is not this copy, and the kit then prints `npx`.
 *
 * A package runner hands the process it starts a `PATH` the shell never sees:
 * npx puts npm's global bin first when it runs a global copy, then each
 * `node_modules/.bin` up from the folder, then npm's own `node-gyp-bin`, and
 * only then the `PATH` it was given. The shell's `PATH` is what follows one of
 * the `node-gyp-bin` folders, but not always the last: a shell that a package
 * runner started, as `npm run` starts a harness, holds that runner's folders
 * and mark too. The CLI cannot tell which mark is the shell's, so under a
 * runner it reads what follows each mark, and names this copy only when it
 * comes first after every one; a runner that leaves no mark gives no `PATH` to
 * read, which names none. A shell's own `PATH` is read whole, a
 * `node_modules/.bin` on it included, since the shell runs what it finds there.
 */
export async function onPath(given: {
  readonly path: string | undefined;
  readonly main: string;
  readonly startedBy: StartedBy;
}): Promise<{ readonly onPath?: "this copy" }> {
  const readings = shellPaths(given);
  if (readings.length === 0) return {};
  for (const folders of readings) {
    if (!(await firstIsThisCopy(folders, given.main))) return {};
  }
  return { onPath: "this copy" };
}

/** Whether the first `politburo` a shell would find in `folders` is this very copy. */
async function firstIsThisCopy(folders: readonly string[], main: string): Promise<boolean> {
  for (const folder of folders) {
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
    if (!isAbsolute(folder)) return false;
    let self: string;
    try {
      self = await realpath(main);
    } catch (error) {
      if (isFileSystemError(error)) return false;
      throw error;
    }
    return found === self;
  }
  return false;
}

/** What started the CLI: a person's or an agent's shell, or a package runner such as npx, which changes the `PATH` it hands on. */
export type StartedBy = "a shell" | "a package runner";

/** What started the CLI, from what npm, pnpm and yarn set for each process they start. */
export function startedBy(env: Readonly<Record<string, string | undefined>>): StartedBy {
  return env.npm_command !== undefined || env.npm_config_user_agent !== undefined ? "a package runner" : "a shell";
}

/**
 * Each reading of the shell's own `PATH`: the whole of it from a shell, and
 * under a package runner what follows each `node-gyp-bin` folder, any of which
 * may be where the shell's begins; none when there is no `PATH`, or a runner
 * left no mark.
 */
function shellPaths(given: {
  readonly path: string | undefined;
  readonly startedBy: StartedBy;
}): readonly (readonly string[])[] {
  if (given.path === undefined) return [];
  const folders = given.path.split(delimiter);
  if (given.startedBy === "a shell") return [folders];
  return folders.flatMap((folder, index) => (basename(folder) === "node-gyp-bin" ? [folders.slice(index + 1)] : []));
}
