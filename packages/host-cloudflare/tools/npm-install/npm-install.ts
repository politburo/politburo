import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

// npm's own install, with the npm the host pins and a configuration of the
// run's own, so no login or registry a person keeps is read: the packed run
// installs its tarball this way, and the update run the version published
// before as well, from the registry's public packages with no credential.

const run = promisify(execFile);

/** The npm the host pins, which the publish workflow packs with. */
export const NPM_BIN: string = join(import.meta.dirname, "..", "..", "node_modules", "npm", "bin");

/**
 * The variables a run behind a proxy reaches the registry with, as a person's
 * npx does, where they are set. npm sends a request to an `https:` registry
 * through `HTTPS_PROXY` alone, never through `HTTP_PROXY`, so that one is not
 * passed on: a machine with only it reaches the registry no more than its npx does.
 */
function proxyEnvironment(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS"].flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/**
 * npm's environment for a run: empty user and global configuration files and
 * a cache in `home`, which is the run's own, and of this machine's environment
 * only its path and proxy, so no `npm_config_` variable, login or registry a
 * person keeps reaches it. The release suite's older CLIs are installed with it too.
 */
export function npmEnvironment(home: string): Readonly<Record<string, string>> {
  const user = join(home, "npmrc");
  const global = join(home, "npmrc-global");
  writeFileSync(user, "");
  writeFileSync(global, "");
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    npm_config_userconfig: user,
    npm_config_globalconfig: global,
    npm_config_cache: join(home, "npm-cache"),
    npm_config_update_notifier: "false",
    ...proxyEnvironment(),
  };
}

/**
 * Installs `from`, a tarball's path or a package's name and version, in the
 * folder, as `npm install` does: with its dependencies' install scripts, as a
 * person's would run, or with none, for a run whose process holds a secret
 * that a script could read from its parent's environment.
 */
export async function npmInstall({
  from,
  folder,
  home,
  scripts,
  signal,
}: {
  readonly from: string;
  readonly folder: string;
  readonly home: string;
  readonly scripts: "run" | "ignored";
  readonly signal?: AbortSignal;
}): Promise<void> {
  const ignore = scripts === "ignored" ? ["--ignore-scripts"] : [];
  await run(process.execPath, [join(NPM_BIN, "npm-cli.js"), "install", "--no-audit", "--no-fund", ...ignore, from], {
    cwd: folder,
    env: npmEnvironment(home),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** The version npm's `latest` tag names for the package, read with no credential. */
export async function npmLatest({ name, home }: { readonly name: string; readonly home: string }): Promise<string> {
  const { stdout } = await run(process.execPath, [join(NPM_BIN, "npm-cli.js"), "view", name, "dist-tags.latest"], {
    cwd: home,
    env: npmEnvironment(home),
  });
  return stdout.trim();
}

/**
 * Every version npm holds of the package, read with no credential. `npm view`
 * prints one version as a JSON string and several as a list, so both are read;
 * anything else throws, for the run to report as npm naming no version.
 */
export async function npmVersions({
  name,
  home,
}: {
  readonly name: string;
  readonly home: string;
}): Promise<readonly string[]> {
  const { stdout } = await run(process.execPath, [join(NPM_BIN, "npm-cli.js"), "view", name, "versions", "--json"], {
    cwd: home,
    env: npmEnvironment(home),
  });
  return versionsPrinted(stdout);
}

/**
 * The releases of the package that npm marks deprecated, read with no
 * credential. The range `*` leaves out pre-releases, which the update passes
 * over anyway.
 */
export async function npmDeprecated({
  name,
  home,
}: {
  readonly name: string;
  readonly home: string;
}): Promise<readonly string[]> {
  const { stdout } = await run(
    process.execPath,
    [join(NPM_BIN, "npm-cli.js"), "view", `${name}@*`, "version", "deprecated", "--json"],
    { cwd: home, env: npmEnvironment(home) },
  );
  return deprecatedPrinted(stdout);
}

/**
 * The deprecated versions in what `npm view <name>@* version deprecated --json`
 * printed. npm prints a version as its bare string when no version in the
 * range is deprecated, and as an object with `deprecated` beside it when one
 * is, each alone when the range holds one version and as a list when it holds
 * more; it prints nothing when the range holds none. Anything else throws.
 */
export function deprecatedPrinted(stdout: string): readonly string[] {
  if (stdout.trim() === "") return [];
  const refused = (): Error =>
    new Error(`npm printed no versions with their deprecation: ${stdout.trim().slice(0, 200)}`);
  let read: unknown;
  try {
    read = JSON.parse(stdout);
  } catch {
    throw refused();
  }
  const each = Array.isArray(read) ? read : [read];
  if (!each.every((seen) => typeof seen === "string" || isVersionSeen(seen))) throw refused();
  return each.flatMap((seen) => (typeof seen !== "string" && seen.deprecated !== undefined ? [seen.version] : []));
}

/** One version as npm prints it with its deprecation: `{ version, deprecated? }`, nothing more. */
function isVersionSeen(seen: unknown): seen is { readonly version: string; readonly deprecated?: string } {
  if (typeof seen !== "object" || seen === null || Array.isArray(seen)) return false;
  const keys = Object.keys(seen);
  const fields: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(seen));
  return (
    keys.every((key) => key === "version" || key === "deprecated") &&
    typeof fields.version === "string" &&
    (fields.deprecated === undefined || typeof fields.deprecated === "string")
  );
}

/**
 * The versions in what `npm view <name> versions --json` printed: one version
 * as a JSON string, several as a list, none as an empty list. Anything else,
 * text that is no JSON included, throws, naming what npm printed.
 */
export function versionsPrinted(stdout: string): readonly string[] {
  const refused = (): Error => new Error(`npm printed no list of versions: ${stdout.trim().slice(0, 200)}`);
  let read: unknown;
  try {
    read = JSON.parse(stdout);
  } catch {
    throw refused();
  }
  const versions = typeof read === "string" ? [read] : read;
  if (!Array.isArray(versions) || !versions.every((version) => typeof version === "string")) throw refused();
  return versions;
}
