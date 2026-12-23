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

/**
 * How to run this CLI again, as a command a person or an agent can paste:
 * the folder's own installed copy when it is this very version, since a
 * harness's allow rule can name that and never `npx` (#288); else the
 * published package by its version through `npx` when this one was
 * installed from it; else Node on this checkout's entry point.
 */
export function cliCommand(given: {
  readonly main: string;
  readonly version: string;
  /** The version of the copy installed in the folder this runs in, when one is. */
  readonly installedHere?: string;
}): string {
  if (!given.main.replaceAll("\\", "/").includes(INSTALLED)) return `node ${shellWord(given.main)}`;
  return given.installedHere === given.version
    ? INSTALLED_CLI
    : `npx -y ${shellWord(`@politburo/cli@${given.version}`)}`;
}
