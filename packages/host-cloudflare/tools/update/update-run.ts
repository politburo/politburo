import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { BUILT_SETTINGS, BUILT_WORKER } from "../build/build.ts";
import { type LocalServer, serveInstalled, startLocal } from "../local-server/local-server.ts";
import { filesUnder, tarballDigest, wrongFiles } from "../packed/packed-run.ts";
import { type Clis, runSuite } from "../suite/suite-run.ts";

// The release suite's update check against the package to be published
// (#501, a part of #496): the version published before, from the registry's
// public packages, is served on the local runtime and given a team, unread
// mail and a listener, then the new package's Worker is served in its place
// on the same storage and at the same address, as a deploy of the new
// package replaces the Worker and keeps each workspace's storage. So a
// release that loses mail, refuses a send or ends a listener fails before it
// is published. Nothing here reaches an account or reads a secret.
// `update.ts` runs it from the command line, as CI does.

const PACKAGE = "@politburo/host-cloudflare";

/** Installs `from`, a tarball's path or the package's name and version, in the empty folder, as `npm install` does. */
export type Install = (given: {
  readonly from: string;
  readonly folder: string;
  readonly home: string;
  /** Ends the install, as an interrupt of the platform run does. */
  readonly signal?: AbortSignal;
}) => Promise<void>;

export type UpdateSettings = {
  /** The packed tarball of the package to be published. */
  readonly tarball: string;
  readonly install: Install;
  /** The version published before, as the registry's `latest` tag names it, read with no credential. */
  readonly previous: (home: string) => Promise<string>;
  /** Prints one line of the record. */
  readonly print: (line: string) => void;
  /** The CLIs the check's listener runs: from npm in CI, as the suite's own script gives them. */
  readonly clis?: Clis;
};

export type UpdateOutcome = "passed" | "failed";

function reasonIn(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A failure the run expects, of npm's lookup or an install, which it prints as its reason and does not run further. */
class NotRunFurther extends Error {}

function versionOf(installed: string): string {
  const manifest: unknown = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  return String(Reflect.get(Object(manifest), "version"));
}

/**
 * Installs the version published before and the tarball, serves the first,
 * runs the suite's update check against it with an update that serves the
 * tarball's Worker on its storage, and prints a record. Its folder and the
 * servers end with the run, whatever its outcome.
 */
export async function runUpdate(settings: UpdateSettings): Promise<UpdateOutcome> {
  const { print } = settings;
  const folder = mkdtempSync(join(tmpdir(), "politburo-update-"));
  const home = join(folder, "home");
  const before = join(folder, "before");
  const after = join(folder, "after");
  for (const made of [home, before, after]) mkdirSync(made);
  let server: LocalServer | undefined;
  // As the packed run's: an interrupt ends the run at once, the server and the folder with it.
  const onInterrupt = (signal: NodeJS.Signals): void => {
    server?.kill();
    rmSync(folder, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  const fail = (reason: string): UpdateOutcome => {
    print("");
    print(`Not run further: ${reason}`);
    return "failed";
  };
  const printedBy: { readonly name: string; readonly server: Pick<LocalServer, "printed"> }[] = [];
  try {
    print("## The release suite's update check against the packed package");
    print("");
    print(
      `Tarball ${basename(settings.tarball)}, sha256 ${tarballDigest(settings.tarball)}, on Node ${process.versions.node}.`,
    );

    const previous = await settings.previous(home).catch((error: unknown) => {
      throw new NotRunFurther(`npm named no version published before: ${reasonIn(error)}`);
    });
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(previous))
      return fail(`npm named no version published before, but "${previous}".`);
    for (const [from, folderOf] of [
      [`${PACKAGE}@${previous}`, before],
      [settings.tarball, after],
    ] as const) {
      await settings.install({ from, folder: folderOf, home }).catch((error: unknown) => {
        throw new NotRunFurther(`npm could not install ${from}: ${reasonIn(error)}`);
      });
    }
    const installedBefore = join(before, "node_modules", ...PACKAGE.split("/"));
    const installedAfter = join(after, "node_modules", ...PACKAGE.split("/"));
    // The version published before is served by this checkout's layout of the package, which a later release may move.
    const missing = [BUILT_WORKER, BUILT_SETTINGS].filter((file) => !existsSync(join(installedBefore, file)));
    if (missing.length > 0)
      return fail(`${PACKAGE} ${previous} lacks ${missing.join(" and ")}, where this run serves its Worker from.`);
    const wrong = wrongFiles(filesUnder(installedAfter));
    if (wrong !== undefined) return fail(wrong);
    const version = versionOf(installedAfter);
    if (version === previous) return fail(`the tarball is ${PACKAGE} ${version}, the version published already.`);
    print(
      `Installed ${PACKAGE} ${previous}, the version published before, and ${version}, the tarball, each in an empty folder.`,
    );

    const environment = {
      // The Node this run is on first, as in the packed run.
      PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
      HOME: home,
      CI: "true",
      WRANGLER_SEND_METRICS: "false",
    };
    const ownerToken = `update-${randomBytes(24).toString("hex")}`;
    const deploymentSecret = `update-${randomBytes(24).toString("hex")}`;
    const shared = {
      folder,
      // One name for both, as a deploy keeps the Worker's: the runtime keeps a Durable Object's storage under it.
      name: "politburo-update",
      // One folder for both, as a deploy keeps each workspace's storage.
      state: join(folder, "state"),
      environment,
      ownerToken,
      ownerPersonId: "update-owner",
      deploymentSecret,
    };
    const first = await startLocal({ ...shared, installed: installedBefore }, (current) => {
      server = current;
    });
    if (!first.ready) {
      return fail(`the local runtime did not serve ${previous}'s Worker. Wrangler printed:\n${first.printed()}`);
    }
    const { port } = first;
    printedBy.push({ name: `of ${previous}`, server: first });
    print(`${previous}'s Worker is served on the local runtime by the Wrangler it installed.`);

    const told: string[] = [];
    const lines: string[] = [];
    const outcome = await runSuite({
      fetch,
      baseUrl: `http://127.0.0.1:${port}/`,
      ownerToken,
      print: (said) => lines.push(said),
      tellOwner: (said) => told.push(said),
      checks: ["update"],
      ...(settings.clis === undefined ? {} : { clis: settings.clis }),
      update: async () => {
        await server?.end();
        // Kept before the wait for ready, so an interrupt while the runtime starts ends this server, not the last.
        // A listener already has this address. The replacement must keep it.
        server = serveInstalled({ ...shared, installed: installedAfter, port });
        printedBy.push({ name: `of ${version}`, server });
        if (!(await server.ready))
          throw new Error(`the local runtime did not serve ${version}'s Worker on the kept storage`);
      },
    });
    print("");
    for (const said of lines) print(said);
    for (const said of told) {
      print("");
      print(`The Worker told its owner, which no package that passes does: ${said}`);
    }
    const passed = outcome === "passed" && told.length === 0;
    if (!passed) {
      for (const { name, server: served } of printedBy) {
        print("");
        print(`### What the local server ${name} printed`);
        print("");
        print(served.printed());
      }
    }
    print("");
    print(
      passed
        ? `The update from ${previous} to ${version} passed.`
        : `The update from ${previous} to ${version} failed.`,
    );
    return passed ? "passed" : "failed";
  } catch (error) {
    // Any other exception is a bug, and crashes with its stack.
    if (error instanceof NotRunFurther) return fail(error.message);
    throw error;
  } finally {
    await server?.end();
    rmSync(folder, { recursive: true, force: true });
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
  }
}
