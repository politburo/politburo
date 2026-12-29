import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildHostPackage } from "../build/build.ts";
import { tarballDigest } from "../packed/packed-run.ts";
import { CHECKS, type RunName, UPDATE_CHECK } from "../suite/suite-run.ts";
import type { Install } from "../update/update-run.ts";
import {
  CODE_UPDATE_WAIT_MS,
  type Deploy,
  FAIL_ON_PURPOSE,
  failsOnPurpose,
  LIST_PAUSE_MS,
  LIST_TRIES,
  LONGEST_UPDATE_MS,
  PLATFORM_PAUSE_MS,
  PLATFORM_WAKE_BOUND_MS,
  type Platform,
  type PlatformSettings,
  runOnPlatform,
  SERVER_PREFIX,
  SETTLE_ASK_MS,
  SETTLE_AT_ONCE,
  SETTLE_PAUSE_MS,
  SETTLE_ROUNDS,
  SETTLE_ROUNDS_MAX,
  SETTLE_WAIT_MS,
  type Suite,
  type Told,
  withoutAccount,
} from "./platform-run.ts";

// The platform run with no account: packages built from this checkout and
// packed by the npm the host pins, an account that is a list of names, a
// deploy that keeps what the package's own deploy keeps, and a suite that
// says what it was given. What the real ones do is the suite's tests', the
// deploy command's and the platform's own; what this run decides is here.

const run = promisify(execFile);
const HOST = join(import.meta.dirname, "..", "..");
const NPM_BIN = join(HOST, "node_modules", "npm", "bin");
const scratch = mkdtempSync(join(tmpdir(), "politburo-platform-run-test-"));
const PUBLISHED = "9.9.0";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SUBDOMAIN = "kept-for-the-suite";
const ACCOUNT_NAME = "Suite's own account";
/** What the pinned Wrangler prints of the account it is logged in to, as on a refusal for a missing permission. */
const WRANGLER_ACCOUNT = [
  "Getting User settings...",
  `👋 You are logged in with an Account API Token, associated with the account ${ACCOUNT_NAME}.`,
  "┌─────────────────────┬──────────────────────────────────┐",
  "│ Account Name        │ Account ID                       │",
  "├─────────────────────┼──────────────────────────────────┤",
  `│ ${ACCOUNT_NAME} │ ${ACCOUNT} │`,
  "└─────────────────────┴──────────────────────────────────┘",
].join("\n");
const tarballs = new Map<string, string>();

async function packed(version: string): Promise<string> {
  const out = join(scratch, `host-${version}`);
  await buildHostPackage({ version, out });
  const into = join(scratch, `packed-${version}`);
  mkdirSync(into);
  const { stdout } = await run(
    process.execPath,
    [join(NPM_BIN, "npm-cli.js"), "pack", "--ignore-scripts", "--pack-destination", into],
    { cwd: out, env: { PATH: process.env.PATH ?? "", HOME: scratch, npm_config_update_notifier: "false" } },
  );
  return join(into, stdout.trim().split("\n").at(-1) ?? "");
}

/** What npm's install leaves, made without the registry. */
const offline: Install = async ({ from, folder }) => {
  await run("tar", ["-xzf", tarballs.get(from) ?? from, "-C", folder]);
  mkdirSync(join(folder, "node_modules", "@politburo"), { recursive: true });
  renameSync(join(folder, "package"), join(folder, "node_modules", "@politburo", "host-cloudflare"));
};

beforeAll(async () => {
  for (const version of [PUBLISHED, "9.9.1", `9.9.1-${FAIL_ON_PURPOSE}.1`])
    tarballs.set(`@politburo/host-cloudflare@${version}`, await packed(version));
}, 120_000);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Given = {
  readonly baseUrl: string;
  readonly ownerToken: string;
  readonly checks: readonly RunName[];
  readonly pauseMs: number;
  readonly wakeBoundMs: number;
  readonly longestUpdateMs: number;
};

/** An account, a deploy and a suite, each recording what it was asked, with one of them failing where a test says. */
function world(
  options: {
    readonly held?: readonly string[];
    readonly deployFails?: string;
    readonly suiteFails?: RunName;
    readonly removalFails?: string;
    /** The list is refused. */
    readonly listFails?: true;
    /** How many reads of the list still show a server after its delete has answered. */
    readonly lingers?: number;
    /** The token may not read the account's name. */
    readonly nameRefused?: true;
    /** How many asks a server answers without its version after each deploy, as a new address may. */
    readonly silentAsks?: number;
    /** The one ask, counted from 1 after each deploy, that a server answers without its version once it had answered. */
    readonly slipAt?: number;
    /** The update's server goes on telling the version before. */
    readonly updateUntold?: true;
    /** The update's server never tells the version before, as its first deploy's address may not answer. */
    readonly previousUntold?: true;
  } = {},
) {
  const held = new Set(options.held ?? []);
  const lingering = new Map<string, number>();
  const asked: string[] = [];
  const tokens = new Map<string, string>();
  const suites: Given[] = [];
  const versions = new Map<string, string>();
  const silent = new Map<string, number>();
  /** How many asks each server was asked since its last deploy. */
  const sinceDeploy = new Map<string, number>();
  let inFlight = 0;
  /** The most asks that were in flight at once. */
  const most = { atOnce: 0 };
  /** Whether the run's folder was still there at each delete of a server it made. */
  const folderAtRemoval: boolean[] = [];
  let runFolder: string | undefined;
  const platform: Platform = {
    workers: async () => {
      asked.push("workers");
      if (options.listFails === true) throw new Error("the platform answered 403, code 10000");
      const shown = [...held, ...lingering.keys()];
      for (const [name, reads] of lingering)
        if (reads <= 1) lingering.delete(name);
        else lingering.set(name, reads - 1);
      return shown;
    },
    remove: async (name) => {
      asked.push(`remove ${name}`);
      if (name.startsWith(`${SERVER_PREFIX}1234-1`) && runFolder !== undefined)
        folderAtRemoval.push(existsSync(runFolder));
      if (name === options.removalFails) throw new Error("the platform answered 500");
      if (held.delete(name) && (options.lingers ?? 0) > 0) lingering.set(name, options.lingers ?? 0);
    },
    accountName: async () => {
      asked.push("account");
      return options.nameRefused === true ? undefined : ACCOUNT_NAME;
    },
  };
  /** The limit each ask was given. */
  const askLimits: number[] = [];
  const told: Told = async ({ baseUrl, ownerToken, limitMs }) => {
    const name = new URL(baseUrl).hostname.split(".")[0] ?? "";
    asked.push(`told ${name}`);
    askLimits.push(limitMs);
    const ask = (sinceDeploy.get(name) ?? 0) + 1;
    sinceDeploy.set(name, ask);
    inFlight += 1;
    most.atOnce = Math.max(most.atOnce, inFlight);
    await new Promise((settled) => setImmediate(settled));
    inFlight -= 1;
    if (ask === options.slipAt) return undefined;
    const left = silent.get(name) ?? 0;
    if (options.previousUntold === true && versions.get(name) === PUBLISHED) return undefined;
    if (left > 0 || ownerToken !== tokens.get(name)) {
      silent.set(name, left - 1);
      return undefined;
    }
    return versions.get(name);
  };
  const deploy: Deploy = async ({ installed, name, config }) => {
    const manifest: unknown = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
    const version = String(Reflect.get(Object(manifest), "version"));
    asked.push(`deploy ${version} as ${name}`);
    held.add(name);
    runFolder = dirname(config);
    silent.set(name, options.silentAsks ?? 0);
    sinceDeploy.set(name, 0);
    if (!(options.updateUntold === true && versions.has(name))) versions.set(name, version);
    const address = `https://${name}.${SUBDOMAIN}.workers.dev`;
    if (name === options.deployFails)
      return {
        code: 1,
        out: `Uploaded ${name} to ${address} on account ${ACCOUNT}, then failed.\n${WRANGLER_ACCOUNT}`,
      };
    const folder = join(config, "politburo", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "deployment.json"), JSON.stringify({ name, address, version }));
    const token = tokens.get(name) ?? `owner-${name}-${"x".repeat(32)}`;
    tokens.set(name, token);
    writeFileSync(join(folder, "owner-token"), `${token}\n`);
    return { code: 0, out: `Deployed to ${address}.` };
  };
  const suite: Suite = async ({
    baseUrl,
    ownerToken,
    checks,
    pauseMs,
    wakeBoundMs,
    update,
    longestUpdateMs,
    print,
  }) => {
    suites.push({ baseUrl, ownerToken, checks, pauseMs, wakeBoundMs, longestUpdateMs });
    asked.push(`suite ${new URL(baseUrl).hostname.split(".")[0] ?? ""}`);
    // A suite that printed what it was given, which the real one never does, is hidden all the same.
    // Naming the account too, where the token may read its name: where it may not, only Wrangler's lines are dropped.
    print(
      `The suite ran ${checks.join(", ")} at ${baseUrl} with ${ownerToken}${options.nameRefused === true ? "" : ` on ${ACCOUNT_NAME}`}.`,
    );
    if (update !== undefined) await update();
    const name = new URL(baseUrl).hostname.split(".")[0] ?? "";
    if (ownerToken !== tokens.get(name)) return "failed";
    return options.suiteFails !== undefined && checks.includes(options.suiteFails) ? "failed" : "passed";
  };
  return { platform, deploy, suite, told, asked, held, suites, folderAtRemoval, askLimits, most };
}

async function runWith(
  version: string,
  given: ReturnType<typeof world>,
  change: Partial<PlatformSettings> = {},
): Promise<{
  readonly outcome: string;
  readonly record: string;
  readonly lines: readonly string[];
  readonly installs: readonly string[];
}> {
  const lines: string[] = [];
  const installs: string[] = [];
  const tarball = tarballs.get(`@politburo/host-cloudflare@${version}`) ?? "";
  const outcome = await runOnPlatform({
    tarball,
    digest: tarballDigest(tarball),
    install: async (given) => {
      installs.push(given.from === tarball ? "the tarball" : given.from);
      await offline(given);
    },
    published: async () => [PUBLISHED],
    deprecated: async () => false,
    platform: given.platform,
    deploy: given.deploy,
    suite: given.suite,
    told: given.told,
    interrupts: () => () => {},
    exit: () => {},
    pause: async (ms) => {
      given.asked.push(`pause ${ms}`);
    },
    run: "1234-1",
    hidden: [ACCOUNT],
    print: (line) => lines.push(line),
    ...change,
  });
  // `lines` goes on filling after the run returns, as an interrupt's handler may still print.
  return { outcome, record: lines.join("\n"), lines, installs };
}

/** A run whose npm holds the versions given; which of them `latest` names does not matter to the run. */
function runPublished(
  version: string,
  given: ReturnType<typeof world>,
  published: readonly string[],
): ReturnType<typeof runWith> {
  return runWith(version, given, { published: async () => published });
}

const NEW = `${SERVER_PREFIX}1234-1-new`;
const UPDATED = `${SERVER_PREFIX}1234-1-update`;

describe("the release suite on the platform", () => {
  test("deletes what an earlier run left, runs both servers' checks and deletes both", async () => {
    const given = world({ held: [`${SERVER_PREFIX}999-2-new`, "another-worker"] });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("passed");
    expect(given.asked.slice(0, 3)).toEqual(["account", "workers", `remove ${SERVER_PREFIX}999-2-new`]);
    expect(given.asked).toContain(`deploy 9.9.1 as ${NEW}`);
    expect(given.asked).toContain(`deploy ${PUBLISHED} as ${UPDATED}`);
    // The update deploys the tarball over the server the version before set up, with its kept settings.
    expect(given.asked.filter((step) => step === `deploy 9.9.1 as ${UPDATED}`)).toHaveLength(1);
    expect(given.suites.map(({ checks }) => checks)).toEqual(expect.arrayContaining([CHECKS, [UPDATE_CHECK]]));
    expect([...given.held]).toEqual(["another-worker"]);
    expect(record).toContain("Deleted the server an earlier run left");
    expect(record).toContain(`Deleted the run's servers: ${NEW}, ${UPDATED}.`);
    expect(record).toContain("The release suite on the platform passed for 9.9.1.");
    // Both servers' owner tokens, which the fake suite printed.
    expect(record).not.toContain("x".repeat(32));
  });

  test("updates a patch to an older line from the highest version below it, not from latest", async () => {
    const given = world();
    const { outcome, record, installs } = await runPublished("9.9.1", given, ["9.8.0", PUBLISHED, "9.9.0.1", "9.10.0"]);
    expect(outcome).toBe("passed");
    expect(installs).toEqual(["the tarball", `@politburo/host-cloudflare@${PUBLISHED}`]);
    expect(given.asked).toContain(`deploy ${PUBLISHED} as ${UPDATED}`);
    expect(record).toContain(`### An update from ${PUBLISHED} to 9.9.1`);
    expect(record).toContain(`${PUBLISHED}, the highest version published below the tarball's that is not deprecated.`);
  });

  test("passes over a version npm marks deprecated for the next one down, and names it", async () => {
    const given = world();
    // Only the versions the tests build can be installed, so the run ends at 9.8.0's install: what it chose is what counts.
    const { record, installs } = await runWith("9.9.1", given, {
      published: async () => ["9.7.0", "9.8.0", PUBLISHED],
      // 9.7.0 is below the version chosen, so it was never passed over and is not named.
      deprecated: async (version) => ["9.7.0", PUBLISHED].includes(version),
    });
    expect(installs).toEqual(["the tarball", "@politburo/host-cloudflare@9.8.0"]);
    expect(record).toContain(`Passed over ${PUBLISHED}, which npm marks deprecated.`);
  });

  test("asks npm of each release from the highest below the tarball's down, and no further than the first it does not mark", async () => {
    const given = world();
    const asked: string[] = [];
    await runWith("9.9.1", given, {
      published: async () => ["9.7.0", "9.10.0", PUBLISHED, "9.8.0", "9.9.0-rc.1"],
      deprecated: async (version) => {
        asked.push(version);
        return version === PUBLISHED;
      },
    });
    expect(asked).toEqual([PUBLISHED, "9.8.0"]);
  });

  test("refuses before any deploy when npm cannot say whether a release is deprecated, naming it", async () => {
    const given = world();
    const { outcome, record, installs } = await runWith("9.9.1", given, {
      deprecated: async () => {
        throw new Error("the registry answered 503");
      },
    });
    expect(outcome).toBe("failed");
    expect(installs).toEqual(["the tarball"]);
    expect(given.asked).toEqual([]);
    expect(record).toContain(`npm could not say whether ${PUBLISHED} is deprecated: the registry answered 503`);
  });

  test("names the releases it passed over when npm then cannot say whether the next is deprecated", async () => {
    const given = world();
    const { outcome, record, installs } = await runWith("9.9.1", given, {
      published: async () => ["9.8.0", PUBLISHED],
      deprecated: async (version) => {
        if (version === PUBLISHED) return true;
        throw new Error("the registry answered 503");
      },
    });
    expect(outcome).toBe("failed");
    expect(installs).toEqual(["the tarball"]);
    expect(given.asked).toEqual([]);
    expect(record).toContain(`Passed over ${PUBLISHED}, which npm marks deprecated.`);
    expect(record).toContain("npm could not say whether 9.8.0 is deprecated: the registry answered 503");
  });

  test("refuses before any deploy when every version below the tarball's is deprecated", async () => {
    const given = world();
    const { outcome, record, installs } = await runWith("9.9.1", given, {
      // Named lowest first, whatever order npm lists them in.
      published: async () => [PUBLISHED, "9.7.0", "9.8.0"],
      deprecated: async () => true,
    });
    expect(outcome).toBe("failed");
    expect(installs).toEqual(["the tarball"]);
    expect(given.asked).toEqual([]);
    expect(record).toContain(`Passed over 9.7.0, 9.8.0 and ${PUBLISHED}, which npm marks deprecated.`);
    expect(record).toContain(
      "npm holds no version of @politburo/host-cloudflare below 9.9.1 that is not deprecated, so there is no update to test.",
    );
  });

  test("updates from the highest release below the tarball's, in whatever order npm lists them", async () => {
    const given = world();
    // Neither the first nor the last nor the lowest of those below: each of the three a wrong choice would pick.
    const { installs } = await runPublished("9.9.1", given, ["9.8.0", PUBLISHED, "9.7.0"]);
    expect(installs).toEqual(["the tarball", `@politburo/host-cloudflare@${PUBLISHED}`]);
  });

  test("updates from the highest release below the tarball's, passing over a pre-release between them", async () => {
    const given = world();
    const { outcome, installs } = await runPublished("9.9.1", given, [PUBLISHED, "9.9.1-rc.1"]);
    expect(outcome).toBe("passed");
    expect(installs).toEqual(["the tarball", `@politburo/host-cloudflare@${PUBLISHED}`]);
  });

  test("updates a pre-release tarball from the highest release below it", async () => {
    const given = world();
    const { installs } = await runPublished(`9.9.1-${FAIL_ON_PURPOSE}.1`, given, ["9.8.0", PUBLISHED, "9.9.1"]);
    expect(installs).toEqual(["the tarball", `@politburo/host-cloudflare@${PUBLISHED}`]);
  });

  test("refuses before any deploy a tarball whose version is not a release's", async () => {
    const given = world();
    const { outcome, record } = await runWith("9.9.1", given, {
      install: async (asked) => {
        await offline(asked);
        const manifest = join(asked.folder, "node_modules", "@politburo", "host-cloudflare", "package.json");
        writeFileSync(
          manifest,
          JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "9.9.1+build.1" }),
        );
      },
    });
    expect(outcome).toBe("failed");
    expect(given.asked).toEqual([]);
    expect(record).toContain(`the tarball's version, "9.9.1+build.1", is not a release's.`);
  });

  test("refuses before any deploy when npm holds no version below the tarball's", async () => {
    const given = world();
    const { outcome, record, installs } = await runPublished(PUBLISHED, given, ["9.9.1"]);
    expect(outcome).toBe("failed");
    expect(installs).toEqual(["the tarball"]);
    expect(given.asked.filter((step) => step.startsWith("deploy"))).toEqual([]);
    expect(record).toContain(
      `npm holds no version of @politburo/host-cloudflare below ${PUBLISHED} that is not deprecated, so there is no update to test.`,
    );
  });

  test("refuses a tarball whose version is latest before it installs the version before", async () => {
    const given = world();
    const { outcome, record, installs } = await runPublished("9.9.1", given, [PUBLISHED, "9.9.1"]);
    expect(outcome).toBe("failed");
    expect(installs).toEqual(["the tarball"]);
    expect(given.asked.filter((step) => step.startsWith("deploy"))).toEqual([]);
    expect(record).toContain("npm holds @politburo/host-cloudflare 9.9.1 already, and a version is published once.");
  });

  test("deletes its servers before it takes its folder away, on a pass and on a failure", async () => {
    for (const given of [world(), world({ suiteFails: UPDATE_CHECK }), world({ deployFails: NEW })]) {
      await runWith("9.9.1", given);
      expect(given.folderAtRemoval.length).toBeGreaterThan(0);
      expect(given.folderAtRemoval.every((there) => there)).toBe(true);
    }
  });

  test("keeps the account's name out of a failed deploy's output, whether or not the token may read it", async () => {
    for (const given of [world({ deployFails: NEW }), world({ deployFails: NEW, nameRefused: true })]) {
      const { outcome, record } = await runWith("9.9.1", given);
      expect(outcome).toBe("failed");
      expect(record).toContain("then failed.");
      expect(record).not.toContain(ACCOUNT_NAME);
      expect(record).not.toContain("logged in with");
    }
  });

  test("drops Wrangler's lines on the account and no other line", () => {
    expect(withoutAccount(`Uploading...\n${WRANGLER_ACCOUNT}\nAuthentication error [code: 10000]`)).toBe(
      "Uploading...\nGetting User settings...\nAuthentication error [code: 10000]",
    );
  });

  test(`starts the suite only once a new server answers ${SETTLE_ROUNDS} rounds in a row, within ${SETTLE_ROUNDS_MAX}`, async () => {
    // Every round before the last SETTLE_ROUNDS answers wrongly, in one ask of its last.
    const atBound = world({ silentAsks: (SETTLE_ROUNDS_MAX - SETTLE_ROUNDS - 1) * SETTLE_AT_ONCE + 1 });
    expect((await runWith("9.9.1", atBound)).outcome).toBe("passed");
    const asks = atBound.asked.filter((step) => step === `told ${NEW}`);
    expect(asks).toHaveLength(SETTLE_ROUNDS_MAX * SETTLE_AT_ONCE);
    // Each ask ends at its limit, so the wait is bounded by time as well as by asks.
    expect(new Set(atBound.askLimits)).toEqual(new Set([SETTLE_ASK_MS]));
    // The asks of a round are made at once, as the suite's checks call side by side.
    expect(atBound.most.atOnce).toBeGreaterThanOrEqual(SETTLE_AT_ONCE);
    expect(atBound.asked.lastIndexOf(`told ${NEW}`)).toBeLessThan(atBound.asked.indexOf(`suite ${NEW}`));

    const past = world({ silentAsks: (SETTLE_ROUNDS_MAX - SETTLE_ROUNDS) * SETTLE_AT_ONCE + 1 });
    const { outcome, record } = await runWith("9.9.1", past);
    expect(outcome).toBe("failed");
    expect(past.suites.map(({ checks }) => checks)).not.toContainEqual(CHECKS);
    expect(record).toContain(
      `the server did not settle: it did not tell its owner it runs 9.9.1, with a workspace's object answering, in ${SETTLE_ROUNDS} rounds in a row of ${SETTLE_AT_ONCE} asks at once within ${SETTLE_WAIT_MS / 1_000} s`,
    );
    expect(past.held.size).toBe(0);
  });

  test("counts the rounds again from one wrong answer, and asks no more once the count is reached", async () => {
    // The last ask of the round that would have settled it.
    const slipped = world({ slipAt: SETTLE_ROUNDS * SETTLE_AT_ONCE });
    expect((await runWith("9.9.1", slipped)).outcome).toBe("passed");
    expect(slipped.asked.filter((step) => step === `told ${NEW}`)).toHaveLength(2 * SETTLE_ROUNDS * SETTLE_AT_ONCE);

    // The first ask past the count is never made.
    const settled = world({ slipAt: SETTLE_ROUNDS * SETTLE_AT_ONCE + 1 });
    expect((await runWith("9.9.1", settled)).outcome).toBe("passed");
    expect(settled.asked.filter((step) => step === `told ${NEW}`)).toHaveLength(SETTLE_ROUNDS * SETTLE_AT_ONCE);
  });

  test("goes on after the update only once its server answers the new version steadily and the platform's deferral has passed", async () => {
    const given = world({ slipAt: 1 });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("passed");
    const after = given.asked.slice(given.asked.indexOf(`deploy 9.9.1 as ${UPDATED}`));
    const deferral = after.indexOf(`pause ${CODE_UPDATE_WAIT_MS}`);
    // One wrong answer after the update's deploy counts again from it, as after the first.
    expect(after.slice(0, deferral).filter((step) => step === `told ${UPDATED}`)).toHaveLength(
      (SETTLE_ROUNDS + 1) * SETTLE_AT_ONCE,
    );
    expect(after.slice(0, deferral).filter((step) => step === `pause ${SETTLE_PAUSE_MS}`)).toHaveLength(SETTLE_ROUNDS);
    expect(CODE_UPDATE_WAIT_MS).toBeGreaterThan(300_000);
    expect(record).toContain(`steadily, and the check waited ${CODE_UPDATE_WAIT_MS / 1_000} s more`);
    // The suite's listener is given the longest update the run allows, deferral and waits included.
    expect(given.suites.map(({ longestUpdateMs }) => longestUpdateMs)).toEqual([LONGEST_UPDATE_MS, LONGEST_UPDATE_MS]);
    // Both servers are new on the platform, so both runs get its longer limits (#549).
    expect(given.suites.map(({ checks, pauseMs, wakeBoundMs }) => ({ checks, pauseMs, wakeBoundMs }))).toEqual([
      { checks: CHECKS, pauseMs: PLATFORM_PAUSE_MS, wakeBoundMs: PLATFORM_WAKE_BOUND_MS },
      { checks: [UPDATE_CHECK], pauseMs: PLATFORM_PAUSE_MS, wakeBoundMs: PLATFORM_WAKE_BOUND_MS },
    ]);

    const untold = world({ updateUntold: true });
    const failed = await runWith("9.9.1", untold);
    expect(failed.outcome).toBe("failed");
    expect(failed.record).toContain("did not tell its owner it runs 9.9.1");
  });

  test("waits at most six minutes for a server, every ask taking its whole limit, and 55 seconds at the least", () => {
    expect(SETTLE_WAIT_MS).toBe(SETTLE_ROUNDS_MAX * SETTLE_ASK_MS + (SETTLE_ROUNDS_MAX - 1) * SETTLE_PAUSE_MS);
    expect(SETTLE_WAIT_MS).toBeLessThanOrEqual(6 * 60_000);
    // Fast wrong answers, such as a new address's 404, still leave two minutes before the rounds that settle it.
    expect((SETTLE_ROUNDS_MAX - SETTLE_ROUNDS) * SETTLE_PAUSE_MS).toBeGreaterThanOrEqual(2 * 60_000);
    // The rounds that settle it span past the 20 seconds after which the platform's own 404 was seen (#545).
    expect((SETTLE_ROUNDS - 1) * SETTLE_PAUSE_MS).toBeGreaterThanOrEqual(55_000);
    // The host's README tells the asks of a round by the number of the suite's checks.
    expect(readFileSync(join(HOST, "README.md"), "utf8")).toContain(`of ${SETTLE_AT_ONCE} asks at once`);
  });

  test("runs the update's suite only once its server tells the version before", async () => {
    const given = world({ previousUntold: true });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("failed");
    expect(record).toContain(`did not tell its owner it runs ${PUBLISHED}`);
    expect(given.suites.map(({ checks }) => checks)).not.toContainEqual([UPDATE_CHECK]);
    expect(given.held.size).toBe(0);
  });

  test("hides an address whole when a value it hides is part of the subdomain", async () => {
    const given = world();
    const { record } = await runWith("9.9.1", given, { hidden: [ACCOUNT, SUBDOMAIN.slice(5)] });
    expect(record).toContain("<hidden>");
    expect(record).not.toContain("workers.dev");
    expect(record).not.toContain(SUBDOMAIN.slice(0, 5));
  });

  test("at an interrupt during a deploy, ends it, waits for it, takes the folder away, says so and exits 143", async () => {
    const given = world();
    let interrupt: ((code: number) => Promise<void>) | undefined;
    let handled: Promise<void> | undefined;
    let again: Promise<void> | undefined;
    let fired = false;
    let stopped = 0;
    const seen: { aborted?: boolean; exitsWhileDeploying?: number } = {};
    const exits: { readonly code: number; readonly folderThere: boolean }[] = [];
    let folder = "";
    const { lines } = await runWith("9.9.1", given, {
      interrupts: (handle) => {
        interrupt = handle;
        return () => {
          stopped += 1;
        };
      },
      exit: (code) => exits.push({ code, folderThere: existsSync(folder) }),
      deploy: async (deploying) => {
        folder = dirname(deploying.config);
        if (!fired) {
          fired = true;
          // A signal comes in a later turn of the event loop, never while the deploy is being started.
          await new Promise((done) => setTimeout(done, 0));
          handled = interrupt?.(143);
          // A second Ctrl-C, as a person may press while waiting, changes nothing.
          again = interrupt?.(130);
          seen.aborted = deploying.signal.aborted;
          await new Promise((done) => setTimeout(done, 50));
          seen.exitsWhileDeploying = exits.length;
        }
        return { code: 137, out: "" };
      },
    });
    await handled;
    await again;
    const record = lines.join("\n");
    expect(seen).toEqual({ aborted: true, exitsWhileDeploying: 0 });
    expect(exits).toEqual([{ code: 143, folderThere: false }]);
    expect(record.match(/Interrupted: ending the run and taking its folder away\./g)).toHaveLength(1);
    expect(record).toContain("The run's servers may still be on the account, which the next run deletes.");
    expect(record).not.toContain("could not be taken away");
    expect(stopped).toBe(1);
  });

  test("listens for an interrupt until its folder is gone", async () => {
    const given = world();
    let folder = "";
    const atStop: boolean[] = [];
    const { outcome } = await runWith("9.9.1", given, {
      interrupts: () => () => atStop.push(existsSync(folder)),
      deploy: async (deploying) => {
        folder = dirname(deploying.config);
        return given.deploy(deploying);
      },
    });
    expect(outcome).toBe("passed");
    expect(atStop).toEqual([false]);
  });

  test("at an interrupt during an install, ends npm and takes the folder away though npm was writing", async () => {
    const given = world();
    let interrupt: ((code: number) => Promise<void>) | undefined;
    let handled: Promise<void> | undefined;
    const exits: { readonly code: number; readonly folderThere: boolean }[] = [];
    let folder = "";
    const { outcome, lines } = await runWith("9.9.1", given, {
      interrupts: (handle) => {
        interrupt = handle;
        return () => {};
      },
      exit: (code) => exits.push({ code, folderThere: existsSync(folder) }),
      // A stand-in npm, a process of its own that writes files until it is ended, and for a moment after, as npm
      // may on SIGTERM.
      install: async ({ folder: into, signal }) => {
        folder = dirname(into);
        const writing = run(
          process.execPath,
          [
            "-e",
            // Fifty files rewritten over and over, so a failed run cannot fill the disk, for 20 s at most.
            "const fs=require('fs');let i=0;setInterval(()=>{for(let j=0;j<50;j++)fs.writeFileSync(process.argv[1]+'/f'+(i++%50),'x')},1);process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),300));setTimeout(()=>process.exit(0),20000)",
            into,
          ],
          signal === undefined ? {} : { signal },
        );
        while (!existsSync(join(into, "f49"))) await new Promise((done) => setTimeout(done, 5));
        handled = interrupt?.(130);
        // Ended, it rejects, as npm's install does.
        await writing;
      },
    });
    await handled;
    const record = lines.join("\n");
    expect(exits).toEqual([{ code: 130, folderThere: false }]);
    expect(record).toContain("Interrupted:");
    expect(record).not.toContain("could not be taken away");
    expect(outcome).toBe("failed");
    expect(given.asked).not.toContain("workers");
  });

  // In a process of its own, as Vitest's keeps alive what Node alone would end, which is where both faults showed.
  for (const [given, signals, code] of [
    ["once", "SIGTERM", 143],
    ["twice", "SIGINT twice", 130],
  ] as const)
    test(`in a process of its own, at ${signals} while what npm started still writes, takes the folder away, says so and exits ${code}`, async () => {
      const stand = join(scratch, `stands-for-a-tarball-${given}`);
      writeFileSync(stand, "x");
      const ran = await new Promise<{
        readonly code: number | null;
        readonly signal: string | null;
        readonly out: string;
      }>((done) => {
        const child = spawn(
          process.execPath,
          [join(import.meta.dirname, "interrupted", "interrupted.ts"), stand, ...(given === "twice" ? ["twice"] : [])],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += String(chunk);
        });
        child.on("close", (exited, signal) => done({ code: exited, signal, out }));
      });
      const folder = /^folder (.+)$/m.exec(ran.out)?.[1] ?? "";
      const there = existsSync(folder);
      // What npm started stops writing half a second after the signal, and the folder is taken away here if a run left it.
      await new Promise((done) => setTimeout(done, 700));
      rmSync(folder, { recursive: true, force: true });
      expect(folder).not.toBe("");
      expect({ code: ran.code, signal: ran.signal, there }).toEqual({ code, signal: null, there: false });
      expect(ran.out.match(/Interrupted: ending the run and taking its folder away\./g)).toHaveLength(1);
      expect(ran.out).toContain("The run's servers may still be on the account, which the next run deletes.");
      expect(ran.out).not.toContain("could not be taken away");
    }, 30_000);

  test("prints no address, account or owner token", async () => {
    const given = world({ deployFails: UPDATED });
    const { record } = await runWith("9.9.1", given);
    for (const kept of [SUBDOMAIN, "workers.dev", ACCOUNT, ACCOUNT_NAME, "x".repeat(32)])
      expect(record).not.toContain(kept);
    expect(record).toContain("Uploaded");
    expect(record).toContain("<hidden>");
  });

  test("fails, and deletes both servers, when a check fails", async () => {
    const given = world({ suiteFails: "smoke" });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("failed");
    expect(given.held.size).toBe(0);
    expect(record).toContain("The release suite on the platform failed for 9.9.1.");
  });

  test("fails when the update check fails, the new server's passing", async () => {
    const given = world({ suiteFails: UPDATE_CHECK });
    expect((await runWith("9.9.1", given)).outcome).toBe("failed");
    expect(given.held.size).toBe(0);
  });

  test("deletes a server whose deploy failed, which may have left a Worker", async () => {
    const given = world({ deployFails: NEW });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("failed");
    expect(given.asked).toContain(`remove ${NEW}`);
    expect(given.held.size).toBe(0);
    expect(record).toContain("Not run further: the deploy of 9.9.1 exited 1");
  });

  test("fails on purpose for a pre-release that names it, with its servers set up and deleted", async () => {
    const given = world();
    const { outcome, record } = await runWith(`9.9.1-${FAIL_ON_PURPOSE}.1`, given);
    expect(outcome).toBe("failed");
    expect(given.asked).toContain(`deploy 9.9.1-${FAIL_ON_PURPOSE}.1 as ${NEW}`);
    expect(given.held.size).toBe(0);
    expect(record).toContain(`names ${FAIL_ON_PURPOSE}, so the suite is given an owner token the server does not hold`);
  });

  test("reads the pre-release that fails on purpose, and no other version", () => {
    expect(failsOnPurpose(`1.0.0-${FAIL_ON_PURPOSE}.1`)).toBe(true);
    expect(failsOnPurpose(`1.0.0-rc.${FAIL_ON_PURPOSE}`)).toBe(true);
    expect(failsOnPurpose("1.0.0")).toBe(false);
    expect(failsOnPurpose(`1.0.0-${FAIL_ON_PURPOSE}x.1`)).toBe(false);
    expect(failsOnPurpose("1.0.0-rc.1")).toBe(false);
  });

  test("fails when a server it made is still on the account", async () => {
    const given = world({ removalFails: UPDATED });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("failed");
    expect(record).toContain(`The run's servers ${UPDATED} may still be on the account, which a later run deletes`);
  });

  test("goes no further when the platform refuses the list, and says why", async () => {
    const given = world({ listFails: true, held: [`${SERVER_PREFIX}999-2-new`] });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("failed");
    expect(record).toContain(
      "Not run further: the platform refused the list of the account's Workers: the platform answered 403, code 10000",
    );
    expect(given.asked).toEqual(["account", "workers"]);
  });

  test("goes no further when the platform refuses to delete what an earlier run left", async () => {
    const earlier = `${SERVER_PREFIX}999-2-new`;
    const given = world({ held: [earlier], removalFails: earlier });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("failed");
    expect(record).toContain(
      `Not run further: the platform refused the delete of ${earlier}: the platform answered 500`,
    );
    expect(given.asked.some((asked) => asked.startsWith("deploy"))).toBe(false);
  });

  test(`reads the list again, ${LIST_PAUSE_MS} ms apart, while a deleted server is still shown, up to ${LIST_TRIES} reads`, async () => {
    const earlier = `${SERVER_PREFIX}999-2-new`;
    const inTime = world({ held: [earlier], lingers: LIST_TRIES - 1 });
    expect((await runWith("9.9.1", inTime)).outcome).toBe("passed");
    expect(inTime.asked.filter((asked) => asked === `pause ${LIST_PAUSE_MS}`)).toHaveLength(2 * (LIST_TRIES - 1));

    const tooLate = world({ held: [earlier], lingers: LIST_TRIES });
    const { outcome, record } = await runWith("9.9.1", tooLate);
    expect(outcome).toBe("failed");
    expect(record).toContain(
      `the servers an earlier run left, ${earlier}, are still on the account after their delete.`,
    );
    expect(tooLate.asked.some((asked) => asked.startsWith("deploy"))).toBe(false);
  });

  test("fails when its own server is still listed after the last read", async () => {
    const given = world({ lingers: LIST_TRIES });
    const { outcome, record } = await runWith("9.9.1", given);
    expect(outcome).toBe("failed");
    expect(record).toContain("may still be on the account, which a later run deletes.");
  });

  test("touches no account for a tarball the build job did not pack", async () => {
    const given = world();
    const { outcome, record } = await runWith("9.9.1", given, { digest: "0".repeat(64) });
    expect(outcome).toBe("failed");
    expect(given.asked).toEqual([]);
    expect(record).toContain("the tarball is not the one the build job packed");
  });

  test("touches no account for the version published already", async () => {
    const given = world();
    const { outcome, record } = await runWith(PUBLISHED, given);
    expect(outcome).toBe("failed");
    expect(given.asked).toEqual([]);
    expect(record).toContain("a version is published once");
  });

  test("refuses a run's id that cannot name a Worker", async () => {
    const given = world();
    for (const id of ["", "Run-1", "1-", "1".repeat(33)]) {
      const { outcome } = await runWith("9.9.1", given, { run: id });
      expect(outcome).toBe("failed");
    }
    expect((await runWith("9.9.1", world(), { run: "1".repeat(32) })).outcome).toBe("passed");
    expect(given.asked).toEqual([]);
  });
});
