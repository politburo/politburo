// A word a POSIX shell reads back as the same text, for a command a hook
// prints for the agent to run: a path with a space or a quote in it would
// otherwise split into several words or end the command early.

const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** The text as one shell word: as it is when it holds only characters a shell leaves alone, else in single quotes. */
export function shellWord(text: string): string {
  if (PLAIN.test(text)) return text;
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}

// Where a package manager puts the published CLI, under its own name.
const INSTALLED = "/node_modules/@politburo/cli/";

/** Where a repository's own copy of the CLI is run from, at the folder's root: the path `init`'s allow rules name. */
export const INSTALLED_CLI = "./node_modules/.bin/politburo";

/** The name a person or an agent types for the CLI installed on the `PATH`, which `init`'s bare allow rules name. */
export const BARE_CLI = "politburo";

/**
 * How to run this CLI again, as a command a person or an agent can paste:
 * the folder's own installed copy when it is this very version, since a
 * harness's allow rule can name that and never `npx` (#288); else plain
 * `politburo` when `onPath` can tell the one the agent's shell would run is
 * this copy or an install of this version (#354, #373); else the published package by its version through
 * `npx` when this one was installed from it; else Node on this checkout's
 * entry point.
 */
export function cliCommand(given: {
  readonly main: string;
  readonly version: string;
  /** The version of the copy installed in the folder this runs in, when one is. */
  readonly installedHere?: string;
  /** Present when `onPath` can tell the `politburo` the agent's shell would run is this copy or an install of this version. */
  readonly onPath?: "this version";
}): string {
  if (!given.main.replaceAll("\\", "/").includes(INSTALLED)) return `node ${shellWord(given.main)}`;
  if (given.installedHere === given.version) return INSTALLED_CLI;
  if (given.onPath === "this version") return BARE_CLI;
  return `npx -y ${shellWord(`@politburo/cli@${given.version}`)}`;
}
