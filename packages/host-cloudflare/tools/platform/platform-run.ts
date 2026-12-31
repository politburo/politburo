import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isReleaseVersion } from "../../src/release-version/release-version.ts";
import { BUILT_COMMAND } from "../build/build.ts";
import { compareReleaseVersions } from "../deploy/release-order.ts";
import { filesUnder, tarballDigest, wrongFiles } from "../packed/packed-run.ts";
import { LOCAL_PAUSE_MS } from "../smoke/smoke-run.ts";
import { CHECKS, type RunName, type SuiteOutcome, UPDATE_CHECK, type Update } from "../suite/suite-run.ts";
import type { Install } from "../update/update-run.ts";

// The release suite on the platform, before publishing (#502, a part of
// #496): the publish workflow's `platform-suite` job runs it, with the
// tarball the build job packed, on an account kept for it alone. It sets up
// a new server from the tarball with the package's own `deploy`, and beside
// it a server from the version published before, which it gives a team and
// then updates with the tarball's `deploy`; runs the suite's checks on the
// first and its update check on the second; and deletes both whatever the
// outcome, after deleting any server an earlier run left. Everything the
// platform is reached through comes in, so its test runs with no account.

const PACKAGE = "@politburo/host-cloudflare";

/** Every server a run makes is named with this, so a later run knows the ones an earlier run left. */
export const SERVER_PREFIX = "politburo-release-suite-";

/** A run's id as the workflow gives it, its run's number and attempt: within a Worker's name's length once named. */
const RUN = /^[0-9a-z]+(?:-[0-9a-z]+)*$/;
const RUN_MAX_LENGTH = 32;

/**
 * The pre-release identifier that makes a run fail on purpose, after its
 * servers are set up: a tag such as `host-v0.3.0-suite-fail.1` shows a
 * release whose suite fails publishes nothing, and that its servers are
 * deleted all the same. Only a pre-release can carry it.
 */
export const FAIL_ON_PURPOSE = "suite-fail";

/** The account's Workers, as the platform's API gives them, and their removal. */
export interface Platform {
  /** The names of every Worker the account holds. */
  readonly workers: () => Promise<readonly string[]>;
  /** Deletes the Worker and its Durable Objects' storage. A Worker that is not there is no fault. */
  readonly remove: (name: string) => Promise<void>;
  /** The account's name, which the record never holds, or nothing where the token cannot read it. */
  readonly accountName: () => Promise<string | undefined>;
}

/**
 * Runs an installed package's `deploy --name <name>`, with its settings kept
 * in `config` as `XDG_CONFIG_HOME`, and ends it and all it started at
 * {@link DEPLOY_LIMIT_MS} or when `signal` aborts.
 */
export type Deploy = (given: {
  readonly installed: string;
  readonly name: string;
  readonly config: string;
  readonly signal: AbortSignal;
}) => Promise<{ readonly code: number; readonly out: string }>;

/**
 * One ask of a server: the version it tells its owner at its root, given
 * only where a workspace's object answers too, as the host does a stranger,
 * and nothing otherwise, as a new address may answer the platform's own 404
 * or an object not yet able to start a `500 fault` (#545). An ask that has
 * no answer by `limitMs` ends as nothing.
 */
export type Told = (given: {
  readonly baseUrl: string;
  readonly ownerToken: string;
  readonly limitMs: number;
}) => Promise<string | undefined>;

/**
 * Listens for SIGINT and SIGTERM, passing on the exit code each calls for, 130
 * or 143; the function it returns stops listening.
 */
export type Interrupts = (handle: (code: number) => Promise<void>) => () => void;

/** The longest an interrupt waits for the deploys it ended to end. */
export const STOP_WAIT_MS = 10_000;
/** How many times, {@link REMOVAL_PAUSE_MS} apart, the run's folder is removed before the run says it is kept. */
export const REMOVAL_TRIES = 20;
export const REMOVAL_PAUSE_MS = 250;

/** The longest a deploy may take; a first deploy of the host takes about a minute. Well inside the job's limit. */
export const DEPLOY_LIMIT_MS: number = 10 * 60_000;
/**
 * A server is taken as settled once {@link SETTLE_ROUNDS} rounds in a row,
 * {@link SETTLE_PAUSE_MS} apart, each of {@link SETTLE_AT_ONCE} asks at once,
 * all told the version deployed (#545). Any other answer starts the count
 * again, since a new workers.dev address was seen to answer once and then
 * 404 for the platform itself some 20 seconds later; 12 rounds span 55
 * seconds at the least. The run gives up after {@link SETTLE_ROUNDS_MAX} rounds.
 */
export const SETTLE_ROUNDS = 12;
/** As many asks at once as the suite's checks run side by side. */
export const SETTLE_AT_ONCE: number = CHECKS.length;
export const SETTLE_PAUSE_MS = 5_000;
/** Rounds that fail fast, such as a new address's 404, leave two minutes before the count needed. */
export const SETTLE_ROUNDS_MAX = 36;
/** The longest one ask may take: an address that takes the call and then hangs is given up on then. */
export const SETTLE_ASK_MS = 5_000;
/** The longest the wait for a server may take, every round taking its asks' whole limit: under six minutes. */
export const SETTLE_WAIT_MS: number = SETTLE_ROUNDS_MAX * SETTLE_ASK_MS + (SETTLE_ROUNDS_MAX - 1) * SETTLE_PAUSE_MS;
/**
 * The wait after the update's deploy before the check goes on: the platform
 * defers a Durable Object's code update by up to 300 seconds, so before this
 * the workspace's object may still run the version before. The margin is
 * for the deploy's own end, after its upload.
 */
export const CODE_UPDATE_WAIT_MS = 330_000;
/** The longest the update may take, which the suite's listener is given beside its own steps. */
export const LONGEST_UPDATE_MS: number = DEPLOY_LIMIT_MS + SETTLE_WAIT_MS + CODE_UPDATE_WAIT_MS;
/**
 * The longest the update's side may take, which is the longer: two deploys, a
 * wait for each, and the deferral. The job's limit leaves room past it for
 * the suite's steps and the deletes; the installs come before any server is
 * set up, so a job ended during them leaves none.
 */
export const LONGEST_WAITS_MS: number = 2 * (DEPLOY_LIMIT_MS + SETTLE_WAIT_MS) + CODE_UPDATE_WAIT_MS;

/**
 * The suite's pause against a new server on the platform, as against a
 * server on the run's own machine: rc.1's round trip took 815 ms there,
 * past half of the second a deployed server's run allows (#549).
 */
export const PLATFORM_PAUSE_MS: number = LOCAL_PAUSE_MS;
/**
 * The suite's wake bound against a new server on the platform: rc.1's wake
 * took 1018 ms there, past the second a deployed server's run allows. The
 * suite asks the deployment's hold to last past it, so a hold's end still
 * cannot pass for a wake (#549).
 */
export const PLATFORM_WAKE_BOUND_MS = 5_000;

/** Runs the suite's checks against a server, printing its record through `print`. */
export type Suite = (given: {
  readonly baseUrl: string;
  readonly ownerToken: string;
  readonly checks: readonly RunName[];
  /** The suite's pause, {@link PLATFORM_PAUSE_MS}. */
  readonly pauseMs: number;
  /** The suite's wake bound, {@link PLATFORM_WAKE_BOUND_MS}. */
  readonly wakeBoundMs: number;
  readonly update?: Update;
  /** The longest the update may take, {@link LONGEST_UPDATE_MS}. */
  readonly longestUpdateMs: number;
  readonly print: (line: string) => void;
}) => Promise<SuiteOutcome>;

export type PlatformSettings = {
  /** The tarball the build job packed. */
  readonly tarball: string;
  /** Its sha256, as the build job recorded it: the tarball tested must be the one published. */
  readonly digest: string;
  readonly install: Install;
  /**
   * Every version the registry holds of the package, read with no credential:
   * the update is from the highest eligible release below the tarball's, which
   * may be of another line where one is passed over (issue #536).
   */
  readonly published: (home: string) => Promise<readonly string[]>;
  /**
   * Whether the registry marks one release deprecated, read with no
   * credential: one that is is passed over as the version before, as a
   * release found broken is deprecated before its fix is tagged (the owners'
   * ruling on issue #536). It is asked of each release from the highest below
   * the tarball's down, until one is not.
   */
  readonly deprecated: (version: string, home: string) => Promise<boolean>;
  readonly platform: Platform;
  readonly deploy: Deploy;
  readonly suite: Suite;
  readonly told: Told;
  readonly interrupts: Interrupts;
  /** Ends the process with the code given, as an interrupt calls for. */
  readonly exit: (code: number) => void;
  /** Waits the time given, between two reads of the account's list or two asks of a server. */
  readonly pause: (ms: number) => Promise<void>;
  /** The run's id, which names its servers. */
  readonly run: string;
  /** Text the record never holds, such as the account's id: each is printed as `<hidden>`. */
  readonly hidden: readonly string[];
  /** Prints one line of the record. */
  readonly print: (line: string) => void;
};

export type PlatformOutcome = "passed" | "failed";

/** A failure the run expects before any server is set up, which it prints as its reason and does not run further. */
class NotRunFurther extends Error {}

function reasonIn(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A refusal of the platform's, which the run expects as it expects npm's, as the reason it went no further. */
function refusedBy(what: string): (error: unknown) => never {
  return (error) => {
    throw new NotRunFurther(`the platform refused ${what}: ${reasonIn(error)}`);
  };
}

/** How many times the account's list is read before a deleted server still on it counts as left. */
export const LIST_TRIES = 5;
/** The pause between two reads: the list may still show a Worker for a moment after its delete has answered. */
export const LIST_PAUSE_MS = 3_000;

/** Those of the names the account still holds, read again a pause apart while any is listed, up to `LIST_TRIES` reads. */
async function stillHeld({
  platform,
  names,
  pause,
}: {
  readonly platform: Platform;
  readonly names: readonly string[];
  readonly pause: (ms: number) => Promise<void>;
}): Promise<readonly string[]> {
  for (let read = 1; ; read += 1) {
    const held = await platform.workers();
    const left = names.filter((name) => held.includes(name));
    if (left.length === 0 || read === LIST_TRIES) return left;
    await pause(LIST_PAUSE_MS);
  }
}

/**
 * What a deploy printed, less what Wrangler says of the account it is
 * logged in to: its line on the token and the table of the account's name
 * and id, which it prints on a refusal such as a missing permission.
 */
export function withoutAccount(printed: string): string {
  return printed
    .split("\n")
    .filter((line) => !/logged in with|associated with the account/i.test(line) && !/^\s*[┌├└│┏┣┗┃╭╰]/.test(line))
    .join("\n");
}

/**
 * A wait that keeps the process alive, so a clean-up that pauses, once npm has
 * ended, still ends before Node does: with nothing else waited on, a top-level
 * await left unsettled ends Node with code 13, its clean-up undone.
 */
function ended(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** SIGINT and SIGTERM, as 130 and 143, each time they come: the run's handler ignores a repeat, which a second Ctrl-C would otherwise end the process with, its folder left. */
export const processInterrupts: Interrupts = (handle) => {
  // The handler ends the process itself; a fault in it is a bug, which the rejection crashes on.
  const on = (signal: NodeJS.Signals): void => {
    handle(signal === "SIGINT" ? 130 : 143).catch((error: unknown) => {
      throw error;
    });
  };
  process.on("SIGINT", on);
  process.on("SIGTERM", on);
  return () => {
    process.off("SIGINT", on);
    process.off("SIGTERM", on);
  };
};

/**
 * Takes the folder away, starting again while a process just ended, such as
 * npm, still writes there, as a removal that finds a file added under it
 * fails; whether it is still there after {@link REMOVAL_TRIES} tries.
 */
async function removeFolder(folder: string): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(folder, { recursive: true, force: true });
      return false;
    } catch {
      if (attempt === REMOVAL_TRIES) return true;
      await ended(REMOVAL_PAUSE_MS);
    }
  }
}

function versionOf(installed: string): string {
  const manifest: unknown = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  return String(Reflect.get(Object(manifest), "version"));
}

/** Whether a version's pre-release asks the run to fail on purpose. */
export function failsOnPurpose(version: string): boolean {
  const hyphen = version.indexOf("-");
  return (
    hyphen !== -1 &&
    version
      .slice(hyphen + 1)
      .split(".")
      .includes(FAIL_ON_PURPOSE)
  );
}

/** A server's address on the account's workers.dev subdomain, which names the account and so is never printed. */
const WORKERS_DEV = /[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev/g;

/** What a deploy kept of the server it set up: the address it answers at and the owner token. */
export function kept(config: string, name: string): { readonly baseUrl: string; readonly ownerToken: string } {
  const folder = join(config, "politburo", name);
  const file: unknown = JSON.parse(readFileSync(join(folder, "deployment.json"), "utf8"));
  const address = Reflect.get(Object(file), "address");
  if (typeof address !== "string") throw new Error(`the deploy of ${name} kept no address`);
  return { baseUrl: address, ownerToken: readFileSync(join(folder, "owner-token"), "utf8").trim() };
}

/**
 * Removes the servers an earlier run left, sets up the two servers, runs the
 * checks on both side by side and prints a record. Its servers, its folder
 * and what it installed end with the run, whatever its outcome.
 */
export async function runOnPlatform(settings: PlatformSettings): Promise<PlatformOutcome> {
  const { print, platform } = settings;
  const secret: string[] = settings.hidden.filter((value) => value !== "");
  // The address first, whole, as a value hidden inside its subdomain would break it up before it was found.
  const hide = (text: string): string =>
    secret.reduce((said, value) => said.split(value).join("<hidden>"), text.replace(WORKERS_DEV, "<hidden>"));
  const out = (line: string): void => print(hide(line));
  const fail = (reason: string): PlatformOutcome => {
    out("");
    out(`Not run further: ${reason}`);
    return "failed";
  };
  if (!RUN.test(settings.run) || settings.run.length > RUN_MAX_LENGTH)
    return fail(`the run's id "${settings.run}" cannot name a Worker.`);
  const names = {
    fresh: `${SERVER_PREFIX}${settings.run}-new`,
    updated: `${SERVER_PREFIX}${settings.run}-update`,
  } as const;
  const folder = mkdtempSync(join(tmpdir(), "politburo-platform-"));
  // An interrupt ends the installs and the deploys' process groups, waits for the deploys to end, and takes the
  // folder, with the owner tokens in it, away, trying again while an ended npm still writes there; the servers
  // are left for the next run to delete, as the waits to delete them could be long.
  const stopping = new AbortController();
  const running = new Set<Promise<unknown>>();
  const tracked = <T>(step: Promise<T>): Promise<T> => {
    running.add(step);
    return step.finally(() => running.delete(step));
  };
  // Set at the first interrupt, whose handler ends the process: the run waits for it before it stops listening, as
  // a Ctrl-C again with no listener would end the process at once, the handler's exit and words not yet given.
  let interrupted: Promise<void> | undefined;
  const stopListening = settings.interrupts(async (code) => {
    if (interrupted !== undefined) return;
    interrupted = handleInterrupt(code);
    await interrupted;
  });
  async function handleInterrupt(code: number): Promise<void> {
    out("");
    out("Interrupted: ending the run and taking its folder away.");
    stopping.abort();
    await Promise.race([Promise.allSettled(running), ended(STOP_WAIT_MS)]);
    const kept = await removeFolder(folder);
    out("The run's servers may still be on the account, which the next run deletes.");
    if (kept) out("Its folder could not be taken away, as something still wrote to it.");
    settings.exit(code);
  }
  const home = join(folder, "home");
  const before = join(folder, "before");
  const after = join(folder, "after");
  for (const made of [home, before, after]) mkdirSync(made);
  // Set once a deploy of a name has started, which may leave a Worker even when it fails.
  const started = new Set<string>();
  let outcome: PlatformOutcome = "failed";
  try {
    outcome = await attempt();
  } finally {
    try {
      // Whatever the outcome, an exception's included, so no server outlives the run but one the platform kept.
      // Before the folder, whose removal throws while anything still writes there.
      if (!(await removeServers({ platform, names: [...started], pause: settings.pause, out }))) outcome = "failed";
    } finally {
      // Listening until the folder is gone, so an interrupt during its removal still takes it away.
      if (await removeFolder(folder)) out("The run's folder could not be taken away, as something still wrote to it.");
      await interrupted;
      stopListening();
    }
  }
  return outcome;

  async function attempt(): Promise<PlatformOutcome> {
    try {
      out("## The release suite on the platform");
      out("");
      const digest = tarballDigest(settings.tarball);
      out(`Tarball ${basename(settings.tarball)}, sha256 ${digest}, on Node ${process.versions.node}.`);
      if (digest !== settings.digest)
        return fail(`the tarball is not the one the build job packed, whose sha256 is ${settings.digest}.`);

      const install = async (from: string, folder: string): Promise<void> => {
        await settings.install({ from, folder, home, signal: stopping.signal }).catch((error: unknown) => {
          throw new NotRunFurther(`npm could not install ${from}: ${reasonIn(error)}`);
        });
      };
      // The tarball first, as its version decides which version the update is from.
      await install(settings.tarball, after);
      const installedAfter = join(after, "node_modules", ...PACKAGE.split("/"));
      const wrong = wrongFiles(filesUnder(installedAfter));
      if (wrong !== undefined) return fail(wrong);
      const version = versionOf(installedAfter);
      if (!isReleaseVersion(version)) return fail(`the tarball's version, "${version}", is not a release's.`);
      const published = await settings.published(home).catch((error: unknown) => {
        throw new NotRunFurther(`npm named no version published before: ${reasonIn(error)}`);
      });
      if (published.includes(version))
        return fail(`npm holds ${PACKAGE} ${version} already, and a version is published once.`);
      const passedOver: string[] = [];
      // The record names each release passed over, a lookup that then fails included.
      const namePassedOver = () => {
        if (passedOver.length > 0) out(`Passed over ${inWords(passedOver)}, which npm marks deprecated.`);
      };
      let previous: string | undefined;
      for (const candidate of releasesBelow({ published, version })) {
        const deprecated = await settings.deprecated(candidate, home).catch((error: unknown) => {
          namePassedOver();
          throw new NotRunFurther(`npm could not say whether ${candidate} is deprecated: ${reasonIn(error)}`);
        });
        if (!deprecated) {
          previous = candidate;
          break;
        }
        passedOver.unshift(candidate);
      }
      namePassedOver();
      if (previous === undefined)
        return fail(
          `npm holds no version of ${PACKAGE} below ${version} that is not deprecated, so there is no update to test.`,
        );
      await install(`${PACKAGE}@${previous}`, before);
      const installedBefore = join(before, "node_modules", ...PACKAGE.split("/"));
      if (!existsSync(join(installedBefore, BUILT_COMMAND)))
        return fail(`${PACKAGE} ${previous} lacks ${BUILT_COMMAND}, the deploy command this run sets it up with.`);
      out(
        `Installed ${PACKAGE} ${version}, the tarball, and ${previous}, the highest version published below the tarball's that is not deprecated.`,
      );

      const accountName = await platform.accountName().catch(refusedBy("the account's name"));
      if (accountName !== undefined && accountName !== "") secret.push(accountName);

      const earlier = await platform
        .workers()
        .then(
          (held) => held.filter((name) => name.startsWith(SERVER_PREFIX)),
          refusedBy("the list of the account's Workers"),
        );
      for (const name of earlier) await platform.remove(name).catch(refusedBy(`the delete of ${name}`));
      // A delete that answered may not have deleted, as the list shows: then no server is set up beside it.
      const lingering = await stillHeld({ platform, names: earlier, pause: settings.pause }).catch(
        refusedBy("the list of the account's Workers"),
      );
      if (lingering.length > 0)
        return fail(
          `the servers an earlier run left, ${lingering.join(", ")}, are still on the account after their delete.`,
        );
      out(
        earlier.length === 0
          ? "The account held no server an earlier run left."
          : `Deleted ${earlier.length === 1 ? "the server" : `the ${earlier.length} servers`} an earlier run left: ${earlier.join(", ")}.`,
      );

      const setUp = async ({
        installed,
        name,
        config,
      }: {
        readonly installed: string;
        readonly name: string;
        readonly config: string;
      }): Promise<void> => {
        started.add(name);
        const deployed = await tracked(settings.deploy({ installed, name, config, signal: stopping.signal }));
        if (deployed.code !== 0)
          throw new Error(
            `the deploy of ${versionOf(installed)} exited ${deployed.code}, and printed:\n${withoutAccount(deployed.out)}`,
          );
      };
      // The two run side by side, each into a record of its own, printed once both have ended.
      const fresh = async (lines: string[]): Promise<SuiteOutcome> => {
        const config = join(folder, "config-new");
        await setUp({ installed: installedAfter, name: names.fresh, config });
        const server = kept(config, names.fresh);
        secret.push(server.baseUrl, server.ownerToken);
        await serving({ told: settings.told, pause: settings.pause, server, version });
        lines.push(
          `Set up a new server from ${version} with its own deploy command, which tells its owner ${version} steadily.`,
        );
        const onPurpose = failsOnPurpose(version);
        if (onPurpose)
          lines.push(
            `${version} names ${FAIL_ON_PURPOSE}, so the suite is given an owner token the server does not hold, and fails.`,
          );
        return settings.suite({
          baseUrl: server.baseUrl,
          ownerToken: onPurpose ? `wrong-${randomBytes(24).toString("hex")}` : server.ownerToken,
          checks: CHECKS,
          pauseMs: PLATFORM_PAUSE_MS,
          wakeBoundMs: PLATFORM_WAKE_BOUND_MS,
          longestUpdateMs: LONGEST_UPDATE_MS,
          print: (line) => lines.push(line),
        });
      };
      const updated = async (lines: string[]): Promise<SuiteOutcome> => {
        const config = join(folder, "config-update");
        await setUp({ installed: installedBefore, name: names.updated, config });
        const server = kept(config, names.updated);
        secret.push(server.baseUrl, server.ownerToken);
        await serving({ told: settings.told, pause: settings.pause, server, version: previous });
        lines.push(`Set up a server from ${previous}, to be updated to ${version} by its deploy command.`);
        return settings.suite({
          baseUrl: server.baseUrl,
          ownerToken: server.ownerToken,
          checks: [UPDATE_CHECK],
          pauseMs: PLATFORM_PAUSE_MS,
          wakeBoundMs: PLATFORM_WAKE_BOUND_MS,
          update: async () => {
            await setUp({ installed: installedAfter, name: names.updated, config });
            // The same address: a deploy over a Worker keeps it, which the check's requests rely on.
            if (kept(config, names.updated).baseUrl !== server.baseUrl)
              throw new Error("the update's deploy kept another address");
            await serving({ told: settings.told, pause: settings.pause, server, version });
            // The Worker tells the new version at once; the workspace's object may run the old one until this has passed.
            await settings.pause(CODE_UPDATE_WAIT_MS);
            lines.push(
              `The update's server told its owner ${version} steadily, and the check waited ${CODE_UPDATE_WAIT_MS / 1_000} s more, past the platform's deferral of the workspace's code update, before going on.`,
            );
          },
          longestUpdateMs: LONGEST_UPDATE_MS,
          print: (line) => lines.push(line),
        });
      };
      const records: readonly { readonly title: string; readonly lines: string[]; readonly check: typeof fresh }[] = [
        { title: `### A new server from ${version}`, lines: [], check: fresh },
        { title: `### An update from ${previous} to ${version}`, lines: [], check: updated },
      ];
      const outcomes = await Promise.all(
        records.map(({ lines, check }) =>
          check(lines).catch((error: unknown): SuiteOutcome => {
            lines.push(`Not run further: ${reasonIn(error)}`);
            return "failed";
          }),
        ),
      );
      for (const { title, lines } of records) {
        out("");
        out(title);
        out("");
        for (const line of lines) out(line);
      }
      const passed = outcomes.every((outcome) => outcome === "passed");
      out("");
      out(
        passed
          ? `The release suite on the platform passed for ${version}.`
          : `The release suite on the platform failed for ${version}.`,
      );
      return passed ? "passed" : "failed";
    } catch (error) {
      // Any other exception is a bug, and crashes with its stack.
      if (error instanceof NotRunFurther) return fail(error.message);
      throw error;
    }
  }
}

/**
 * Deletes the run's servers and checks the account holds none of them, which
 * it says in the record. False when one is still there: a later run deletes
 * it, but this one fails, so the account's state is seen.
 */
export async function removeServers({
  platform,
  names,
  pause,
  out,
}: {
  readonly platform: Platform;
  readonly names: readonly string[];
  readonly pause: (ms: number) => Promise<void>;
  readonly out: (line: string) => void;
}): Promise<boolean> {
  if (names.length === 0) return true;
  const faults: string[] = [];
  for (const name of names)
    await platform.remove(name).catch((error: unknown) => faults.push(`${name}: ${reasonIn(error)}`));
  const left = await stillHeld({ platform, names, pause }).catch((error: unknown) => {
    faults.push(`the list of Workers: ${reasonIn(error)}`);
    return names;
  });
  out("");
  if (left.length === 0) {
    out(`Deleted the run's servers: ${names.join(", ")}.`);
    return true;
  }
  out(
    `The run's servers ${left.join(", ")} may still be on the account, which a later run deletes${faults.length === 0 ? "" : `; the platform answered ${faults.join("; ")}`}.`,
  );
  return false;
}

/**
 * The releases published that come before `version` by SemVer's precedence,
 * highest first, for the version before to be chosen from (issue #536). A
 * pre-release is passed over, as a team updates from a release, and so is a
 * version in a form no release is built in; neither is named.
 */
function releasesBelow({
  published,
  version,
}: {
  readonly published: readonly string[];
  readonly version: string;
}): readonly string[] {
  return published
    .filter((each) => isReleaseVersion(each) && !each.includes("-") && compareReleaseVersions(each, version) < 0)
    .toSorted((one, other) => compareReleaseVersions(other, one));
}

/** Versions named in a sentence: `a`, `a and b`, `a, b and c`. */
function inWords(versions: readonly string[]): string {
  return versions.length < 2 ? versions.join("") : `${versions.slice(0, -1).join(", ")} and ${versions.at(-1)}`;
}

// The suite starts only once the address answers steadily as the version deployed, which a new address may not
// at once; no check asks again after, so a settled server that then answers wrongly fails the run (#545).
export async function serving({
  told,
  pause,
  server,
  version: deployed,
}: {
  readonly told: Told;
  readonly pause: (ms: number) => Promise<void>;
  readonly server: { readonly baseUrl: string; readonly ownerToken: string };
  readonly version: string;
}): Promise<void> {
  let inARow = 0;
  for (let round = 1; ; round += 1) {
    const answers = await Promise.all(
      Array.from({ length: SETTLE_AT_ONCE }, () => told({ ...server, limitMs: SETTLE_ASK_MS })),
    );
    inARow = answers.every((answer) => answer === deployed) ? inARow + 1 : 0;
    if (inARow === SETTLE_ROUNDS) return;
    if (round === SETTLE_ROUNDS_MAX)
      throw new Error(
        `the server did not settle: it did not tell its owner it runs ${deployed}, with a workspace's object answering, in ${SETTLE_ROUNDS} rounds in a row of ${SETTLE_AT_ONCE} asks at once within ${SETTLE_WAIT_MS / 1_000} s of its deploy`,
      );
    await pause(SETTLE_PAUSE_MS);
  }
}
