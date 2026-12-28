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

/** The variables a run behind a proxy reaches the registry with, as a person's npx does, where they are set. */
function proxyEnvironment(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS"].flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

function environment(home: string): Readonly<Record<string, string>> {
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

/** Installs `from`, a tarball's path or a package's name and version, in the folder, as `npm install` does. */
export async function npmInstall({
  from,
  folder,
  home,
}: {
  readonly from: string;
  readonly folder: string;
  readonly home: string;
}): Promise<void> {
  await run(process.execPath, [join(NPM_BIN, "npm-cli.js"), "install", "--no-audit", "--no-fund", from], {
    cwd: folder,
    env: environment(home),
  });
}

/** The version npm's `latest` tag names for the package, read with no credential. */
export async function npmLatest({ name, home }: { readonly name: string; readonly home: string }): Promise<string> {
  const { stdout } = await run(process.execPath, [join(NPM_BIN, "npm-cli.js"), "view", name, "dist-tags.latest"], {
    cwd: home,
    env: environment(home),
  });
  return stdout.trim();
}
