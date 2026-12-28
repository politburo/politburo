import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { BUILT_COMMAND, BUILT_NOTICES, BUILT_SETTINGS, BUILT_WORKER } from "../build/build.ts";
import { runSmoke } from "../smoke/smoke-run.ts";
import { CHECKS, type Clis, runSuite } from "../suite/suite-run.ts";
import { pageDeploys, pageVersion } from "../your-own-page/your-own-page.ts";

// The release suite against the package to be published (#500, a part of
// #496): the packed tarball, installed in an empty folder, its command's dry
// run as docs/your-own.md shows it, and its Worker served on the local
// runtime by the Wrangler it installed, with the suite run against that
// server over real HTTP. Nothing here reaches an account or reads a secret:
// the owner token and the deployment secret are made for the run and live
// only in its folder and the server's process. `packed.ts` runs it from the
// command line, as CI does on each Node line `engines` admits.

const run = promisify(execFile);
const PACKAGE = "@politburo/host-cloudflare";

/** What a tarball of the package holds, as the build writes it and npm packs it. */
export const PACKED_FILES: readonly string[] = [
  "LICENSE",
  "README.md",
  BUILT_COMMAND,
  BUILT_NOTICES,
  BUILT_SETTINGS,
  BUILT_WORKER,
  "package.json",
].sort();

/**
 * The step of the smoke run the local runtime cannot pass: Wrangler's local
 * server does not pass a client's disconnect on to the Worker, so no handover
 * is recorded for a listener that went away. The host's readme says so, and
 * only a deployed Worker shows the step passing.
 */
export const LOCAL_SMOKE_STEP = "No handover was recorded for the listener that went away";

/** How long the local server may take to say it is ready, a first start of the runtime included. */
const READY_MS = 120_000;

/**
 * Installs the tarball in the empty folder, as npm would: the package under
 * `node_modules`, its one dependency, Wrangler, beside it, and its command in
 * `node_modules/.bin`. CI gives npm itself; a test gives an install that
 * needs no registry.
 */
export type Install = (given: {
  readonly tarball: string;
  readonly folder: string;
  readonly home: string;
}) => Promise<void>;

export type PackedSettings = {
  readonly tarball: string;
  readonly install: Install;
  /** The npm whose `npx` runs the guide's line: the one the host pins, which the publish workflow packs with. */
  readonly npx: string;
  /** Prints one line of the record. */
  readonly print: (line: string) => void;
  /** The suite's checks to run beside the smoke run; every one when absent. A test runs fewer. */
  readonly checks?: readonly (typeof CHECKS)[number][];
  /** The CLIs the older sessions' check runs: from npm in CI, as the suite's own script gives them. */
  readonly clis?: Clis;
};

export type PackedOutcome = "passed" | "failed";

/** The tarball's SHA-256, in hex, as `sha256sum` prints it: what a later part checks the published tarball against. */
export function tarballDigest(tarball: string): string {
  return createHash("sha256").update(readFileSync(tarball)).digest("hex");
}

/** The files a folder holds, by their paths under it, with no folder of `node_modules`. */
export function filesUnder(folder: string): readonly string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((path) => !path.split(/[\\/]/).includes("node_modules") && statSync(join(folder, path)).isFile())
    .map((path) => path.split("\\").join("/"))
    .sort();
}

/** Why an installed package's files are not the ones a tarball holds, or nothing when they are. */
export function wrongFiles(files: readonly string[]): string | undefined {
  const missing = PACKED_FILES.filter((file) => !files.includes(file));
  const extra = files.filter((file) => !PACKED_FILES.includes(file));
  const parts = [
    ...(missing.length === 0 ? [] : [`it lacks ${missing.join(", ")}`]),
    ...(extra.length === 0 ? [] : [`it holds ${extra.join(", ")}, which no build writes`]),
  ];
  return parts.length === 0 ? undefined : `The installed package is not the one the build packs: ${parts.join("; ")}.`;
}

/** A port on the loopback that was free a moment ago, for the local server to listen on. */
async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new Error("The loopback gave no port");
  return address.port;
}

/** Ends the local server and every process it started, by its own process group. */
async function end(child: ChildProcess): Promise<void> {
  const group = child.pid;
  if (group === undefined) return;
  // The group may be gone already, Wrangler and the runtime with it.
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-group, name);
    } catch (error) {
      if (Reflect.get(Object(error), "code") !== "ESRCH") throw error;
    }
  };
  const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "exit");
  signal("SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 10_000)))]);
  // Cleared, or the run would wait out the ten seconds after it has finished.
  clearTimeout(timer);
  // Wrangler's exit does not end the runtime it started, which may hold the pipes open, so the group is ended whole.
  signal("SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/**
 * Installs the tarball, checks it holds what the build packs, runs the guide's
 * dry run with its command, serves its Worker on the local runtime and runs
 * the smoke run and the suite against it, printing a record of each part. Its
 * folder and the server end with the run, whatever its outcome.
 */
export async function runPacked(settings: PackedSettings): Promise<PackedOutcome> {
  const { print } = settings;
  const folder = mkdtempSync(join(tmpdir(), "politburo-packed-"));
  const home = join(folder, "home");
  const project = join(folder, "project");
  mkdirSync(home);
  mkdirSync(project);
  let server: ChildProcess | undefined;
  // From the folder's making to the run's very end, an interrupt ends the run at once: it reaches this process
  // alone where it is sent to it, and the server has a group of its own, so the server is ended here and the
  // folder taken away. One during an install may leave the folder behind, as npm may still be writing to it.
  const onInterrupt = (signal: NodeJS.Signals): void => {
    try {
      if (server?.pid !== undefined) process.kill(-server.pid, "SIGKILL");
    } catch (error) {
      if (Reflect.get(Object(error), "code") !== "ESRCH") throw error;
    }
    rmSync(folder, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  const fail = (reason: string): PackedOutcome => {
    print("");
    print(`Not run further: ${reason}`);
    return "failed";
  };
  try {
    print("## The release suite against the packed package");
    print("");
    print(
      `Tarball ${basename(settings.tarball)}, sha256 ${tarballDigest(settings.tarball)}, on Node ${process.versions.node}.`,
    );

    await settings.install({ tarball: settings.tarball, folder: project, home });
    const installed = join(project, "node_modules", ...PACKAGE.split("/"));
    const wrong = wrongFiles(filesUnder(installed));
    if (wrong !== undefined) return fail(wrong);
    const manifest: unknown = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
    const version = String(Reflect.get(Object(manifest), "version"));
    print(`Installed ${PACKAGE} ${version} in an empty folder, with the files the build packs.`);

    // Configurations of the run's own, apart, since npm refuses one file read as both.
    const userrc = join(home, "npmrc-user");
    const globalrc = join(home, "npmrc-global");
    writeFileSync(userrc, "");
    writeFileSync(globalrc, "");
    const environment = {
      // The Node this run is on first, so the command's `#!/usr/bin/env node` runs on the line the record names.
      PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
      HOME: home,
      npm_config_userconfig: userrc,
      npm_config_globalconfig: globalrc,
      CI: "true",
      WRANGLER_SEND_METRICS: "false",
      npm_config_cache: join(folder, "npm-cache"),
      npm_config_update_notifier: "false",
    };

    // The guide's own line, run as it shows it, but for the version, which the page pins and the tarball names.
    const dry = pageDeploys().filter(({ args }) => args.includes("--dry-run"));
    const [line] = dry;
    if (dry.length !== 1 || line?.shown === undefined)
      return fail("docs/your-own.md shows no one dry run with its output.");
    const ran = await run(process.execPath, [settings.npx, "--no", PACKAGE, ...line.args], {
      cwd: project,
      env: environment,
    }).catch((error: unknown) => ({
      stdout: String(Reflect.get(Object(error), "stdout") ?? ""),
      failed: `it exited ${String(Reflect.get(Object(error), "code"))}, saying: ${String(Reflect.get(Object(error), "stderr") ?? "").trim()}`,
    }));
    const shown = `${line.shown.join("\n")}\n`;
    const named = `its command's dry run, \`deploy ${line.args.slice(1).join(" ")}\`,`;
    if ("failed" in ran) return fail(`${named} failed: ${ran.failed}`);
    if (ran.stdout.split(version).join(pageVersion()) !== shown) {
      return fail(`${named} did not print what docs/your-own.md shows, but: ${ran.stdout.trim()}`);
    }
    print(`Its command's dry run printed what docs/your-own.md shows.`);

    // The Worker and settings the command uploads, served by the Wrangler it installed, as its own dependency.
    const settingsFile: unknown = JSON.parse(readFileSync(join(installed, BUILT_SETTINGS), "utf8"));
    const config = join(folder, "deployment.json");
    writeFileSync(
      config,
      JSON.stringify({
        ...Object(settingsFile),
        name: "politburo-packed",
        main: join(installed, BUILT_WORKER),
        no_bundle: true,
        vars: { ...Object(Reflect.get(Object(settingsFile), "vars")), OWNER_PERSON_ID: "packed-owner" },
      }),
    );
    const wrangler = join(
      dirname(createRequire(join(installed, "package.json")).resolve("wrangler/package.json")),
      "bin",
      "wrangler.js",
    );
    const ownerToken = `packed-${randomBytes(24).toString("hex")}`;
    const deploymentSecret = `packed-${randomBytes(24).toString("hex")}`;
    const port = await freePort();
    // A process group of its own, so the run ends the runtime Wrangler starts with it, and nothing else.
    const child = spawn(
      process.execPath,
      [
        wrangler,
        "dev",
        "--config",
        config,
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--persist-to",
        join(folder, "state"),
        "--show-interactive-dev-session=false",
        "--var",
        `OWNER_TOKEN:${ownerToken}`,
        "--var",
        `DEPLOYMENT_SECRET:${deploymentSecret}`,
      ],
      { cwd: folder, env: environment, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    server = child;
    let printed = "";
    // What Wrangler printed may name the bindings' values, the two the run made among them.
    const redacted = (): string =>
      printed.split(ownerToken).join("<owner token>").split(deploymentSecret).join("<deployment secret>").trim();
    const ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), READY_MS);
      for (const stream of [child.stdout, child.stderr]) {
        stream?.setEncoding("utf8").on("data", (text: string) => {
          printed += text;
          if (printed.includes(`Ready on http://127.0.0.1:${port}`)) {
            clearTimeout(timer);
            resolve(true);
          }
        });
      }
      child.on("close", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (!(await ready))
      return fail(`the local runtime did not serve the installed Worker. Wrangler printed:\n${redacted()}`);
    print(`Its Worker is served on the local runtime by the Wrangler it installed.`);

    const checks = (settings.checks ?? CHECKS).filter((name) => name !== "smoke");
    if (checks.length === 0) return fail("no check of the suite's was given beside the smoke run.");
    const baseUrl = `http://127.0.0.1:${port}/`;
    // On a deployment, what the Worker tells its owner alone is a private word; here the settings are the tarball's,
    // so a word such as a missing directory is a fault of the package, and fails the run.
    const told: string[] = [];
    const tellOwner = (said: string): void => {
      told.push(said);
    };
    const smokeLines: string[] = [];
    const suiteLines: string[] = [];
    const [smoke, suite] = await Promise.all([
      runSmoke({
        fetch,
        baseUrl,
        workspace: `packed-smoke-${Date.now().toString(36)}`,
        ownerToken,
        print: (said) => smokeLines.push(said),
        tellOwner,
      }),
      runSuite({
        fetch,
        baseUrl,
        ownerToken,
        print: (said) => suiteLines.push(said),
        tellOwner,
        checks,
        ...(settings.clis === undefined ? {} : { clis: settings.clis }),
      }),
    ]);
    const smokeJudged = judgeLocalSmoke(smoke, smokeLines);
    print("");
    print("### The smoke run, on the local runtime");
    print("");
    for (const said of smokeLines) print(said);
    print("");
    print(smokeJudged.said);
    print("");
    for (const said of suiteLines) print(said);
    for (const said of told) {
      print("");
      print(`The Worker told its owner, which no package that passes does: ${said}`);
    }
    const passed = smokeJudged.passed && suite === "passed" && told.length === 0;
    if (!passed) {
      // What the server said is lost with its folder, and a Worker that failed on one Node line alone shows it only here.
      print("");
      print("### What the local server printed");
      print("");
      print(redacted());
    }
    print("");
    print(passed ? "The packed package passed." : "The packed package failed.");
    return passed ? "passed" : "failed";
  } finally {
    if (server !== undefined) await end(server);
    rmSync(folder, { recursive: true, force: true });
    // Last, since the wait for the server to end is one an interrupt may come in.
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
  }
}

/**
 * The smoke run's outcome on the local runtime: passed whole, or stopped at
 * {@link LOCAL_SMOKE_STEP} alone, its last row, with every earlier one passed.
 * Any other failure fails the run.
 */
export function judgeLocalSmoke(
  outcome: "passed" | "failed",
  lines: readonly string[],
): { readonly passed: boolean; readonly said: string } {
  if (outcome === "passed") return { passed: true, said: "The smoke run passed whole." };
  const rows = lines.filter((line) => /^\| \d+ \|/.test(line));
  const last = rows.at(-1) ?? "";
  const earlier = rows.slice(0, -1);
  const atLocalStep = last.startsWith(`| ${rows.length} | ${LOCAL_SMOKE_STEP} | FAIL |`);
  // The one way a disconnect the runtime did not pass on fails the step: the ack it should refuse is taken.
  const forTheDisconnect = lines.includes(
    `Failed at step ${rows.length}, "${LOCAL_SMOKE_STEP}": expected 409 delivery_not_handed_over, got 200.`,
  );
  if (atLocalStep && forTheDisconnect && earlier.every((row) => row.includes(" | pass | "))) {
    return {
      passed: true,
      said: `The smoke run passed every step up to step ${rows.length}, "${LOCAL_SMOKE_STEP}", which the local runtime cannot pass, as it does not pass a client's disconnect on to the Worker, so the run stopped there and its later steps, a receive from the same cursor and the second message's acks, were not run; only a deployed Worker shows them passing, and the suite's session check makes a receive and both acks.`,
    };
  }
  return { passed: false, said: "The smoke run failed at a step the local runtime can pass." };
}
