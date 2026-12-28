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
  const read: unknown = JSON.parse(stdout);
  const versions = typeof read === "string" ? [read] : read;
  if (!Array.isArray(versions) || !versions.every((version) => typeof version === "string"))
    throw new Error(`npm printed no list of versions: ${stdout.trim().slice(0, 200)}`);
  return versions;
}
