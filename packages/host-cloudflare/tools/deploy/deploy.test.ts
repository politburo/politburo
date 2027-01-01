import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { HOLD_LIMIT_MAX, HOLD_LIMIT_MIN } from "../../src/hold-limit/hold-limit.ts";
import { workerSettings } from "../build/build.ts";
import { configHome, type DeployIo, deploy, VERSION_WAIT_MS, type WranglerRun } from "./deploy.ts";

// The deploy command with everything it reaches given by the test: a fake
// Wrangler that records each call and answers as a script says, a package
// folder holding a stand-in for the build's output, and a home of the test's
// own. Nothing here reaches an account or a deployed Worker.

const scratch = mkdtempSync(join(tmpdir(), "politburo-deploy-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let made = 0;
function folders(): { readonly home: string; readonly packageFolder: string } {
  made += 1;
  const root = join(scratch, String(made));
  const packageFolder = join(root, "package");
  mkdirSync(join(packageFolder, "dist"), { recursive: true });
  writeFileSync(join(packageFolder, "dist", "worker.js"), "export default {};\n");
  writeFileSync(
    join(packageFolder, "dist", "worker-settings.json"),
    JSON.stringify({ compatibility_date: "2026-12-01", vars: { HOST_VERSION: "1.2.0" }, migrations: [] }),
  );
  return { home: join(root, "config", "politburo"), packageFolder };
}

type Call = {
  readonly args: readonly string[];
  readonly input?: string;
  readonly cwd: string;
  readonly show: boolean;
  readonly kept: boolean;
  readonly token: boolean;
  /** What the command had printed to standard output when it made the call. */
  readonly printed: readonly string[];
};

/** Wrangler's answer as a test gives it: its standard output is the whole of `out` unless it says otherwise. */
type Answer = { readonly code: number; readonly out: string; readonly stdout?: string };

// Wrangler's words below are what the pinned Wrangler (4.173.1) printed, run against a local server answering as
// the platform does, on 26 Dec 2026; wrangler-answers.test.ts runs it so again and reads its answers with the
// command. Its warning that a proxy is set, the line naming its log file and the table of the Worker's bindings
// are left out.
const NO_WORKER: Answer = {
  code: 1,
  out:
    '\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mWorker "my-team" not found.\u001b[0m\n\n  \n' +
    "  If this is a new Worker, run `wrangler deploy` first to create it.\n" +
    "  Otherwise, check that the Worker name is correct and you're logged into the right account.\n",
  stdout: "\n",
};
const DEPLOYED: Answer = {
  code: 0,
  out:
    "Total Upload: 0.02 KiB / gzip: 0.04 KiB\nWorker Startup Time: 1 ms\n" +
    "Uploaded my-team (0.02 sec)\nDeployed my-team triggers (0.01 sec)\n" +
    "  https://my-team.example-account.workers.dev\nCurrent Version ID: undefined\n",
};
/** A secret set, as the pinned Wrangler says it; the command reads only its exit code. */
const SECRET_SET: Answer = {
  code: 0,
  out: '🌀 Creating the secret for the Worker "my-team"\n✨ Success! Uploaded secret OWNER_TOKEN\n',
};
// The failures elsewhere in this file ("Not logged in.", "fault", "✘ [ERROR] it failed" and the like) are not
// Wrangler's words and need not be: for a step that fails the command reads only the exit code and prints what
// Wrangler said as it is. A list of secrets is written as compact JSON, where the pinned Wrangler prints the same
// array indented with each secret's type (`[{ "name": …, "type": "secret_text" }]`), which the command reads alike.

/** A run of the command: `answer` gives Wrangler's answer to each call, by its first two words. */
async function run(options: {
  readonly args: readonly string[];
  readonly version?: string;
  readonly at?: { readonly home: string; readonly packageFolder: string };
  readonly answer?: (args: readonly string[]) => Answer | Promise<Answer>;
  readonly fetch?: DeployIo["fetch"];
  /** Standard error's lines, given by a test whose run throws, which returns nothing to read them from. */
  readonly err?: string[];
}) {
  const at = options.at ?? folders();
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = options.err ?? [];
  let byte = 0;
  const answer =
    options.answer ??
    ((args: readonly string[]): Answer => {
      if (args[0] === "secret" && args[1] === "list") return NO_WORKER;
      if (args[0] === "deploy") return DEPLOYED;
      return SECRET_SET;
    });
  const code = await deploy({
    args: options.args,
    home: at.home,
    packageFolder: at.packageFolder,
    version: options.version ?? "1.2.0",
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    wrangler: async (args, { cwd, input, show }) => {
      const name = "my-team";
      calls.push({
        args,
        ...(input === undefined ? {} : { input }),
        cwd,
        show,
        kept: existsSync(join(at.home, name, "deployment.json")),
        token: existsSync(join(at.home, name, "owner-token")),
        printed: [...out],
      });
      const given = await answer(args);
      const run: WranglerRun = { code: given.code, out: given.out, stdout: given.stdout ?? given.out };
      return run;
    },
    fetch: options.fetch ?? (async () => new Response(null, { status: 404 })),
    // Distinct bytes per call, so the deployment secret and the owner token differ.
    randomBytes: (count) => Uint8Array.from({ length: count }, () => (byte++ * 37 + 11) % 256),
  });
  const kept = join(at.home, "my-team", "deployment.json");
  return {
    code,
    calls,
    out,
    err,
    at,
    kept: existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")) : undefined,
    config: (): Record<string, unknown> => JSON.parse(readFileSync(join(at.home, "my-team", "wrangler.json"), "utf8")),
  };
}

const words = (call: Call) => call.args.slice(0, 2).join(" ");

describe("the deploy command's first run", () => {
  it("says what it is deploying before it first calls Wrangler, and not before a refusal of its own", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team"] });
    const first =
      "Deploying @politburo/host-cloudflare 1.2.0 as my-team: Wrangler is asked for the Worker's secrets first.";
    expect(result.calls[0]?.printed).toEqual([first]);
    expect(result.out[0]).toBe(first);
    expect(result.out.join(" ")).toContain("Added redact_query_string: true");
    const refused = await run({
      args: ["deploy", "--name", "my-team", "--owner-token-file", join(scratch, "none", "t")],
    });
    expect(refused.code).toBe(1);
    expect(refused.out).toEqual([]);
  });

  it("writes the file, deploys, and sets each secret from standard input, in that order", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team"] });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.calls.map(words)).toEqual(["secret list", "deploy --config", "secret put", "secret put"]);
    const [list, deployed, secret, token] = result.calls;
    // The file is kept before the Worker is deployed, and the token's file before the token is set.
    expect([list?.kept, deployed?.kept, token?.kept]).toEqual([false, true, true]);
    expect([secret?.token, token?.token]).toEqual([false, true]);
    const config = join(result.at.home, "my-team", "wrangler.json");
    expect(secret?.args).toEqual(["secret", "put", "DEPLOYMENT_SECRET", "--name", "my-team", "--config", config]);
    expect(token?.args).toEqual(["secret", "put", "OWNER_TOKEN", "--name", "my-team", "--config", config]);
    expect(secret?.input).toMatch(/^[0-9a-f]{64}$/);
    const kept = readFileSync(join(result.at.home, "my-team", "owner-token"), "utf8").trim();
    expect(token?.input).toBe(kept);
    expect(kept).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.kept).toEqual({
      name: "my-team",
      ownerPersonId: "owner",
      observability: { enabled: true, redact_query_string: true, logs: { enabled: true, invocation_logs: false } },
      address: "https://my-team.example-account.workers.dev",
      version: "1.2.0",
    });
    expect(result.out.join("\n")).toContain("POLITBURO_URL=https://my-team.example-account.workers.dev");
  });

  it("keeps the folder 700 and every file in it 600", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team"] });
    const mode = (path: string) => statSync(path).mode & 0o777;
    const folder = join(result.at.home, "my-team");
    expect([
      mode(folder),
      ...["deployment.json", "owner-token", "wrangler.json"].map((f) => mode(join(folder, f))),
    ]).toEqual([0o700, 0o600, 0o600, 0o600]);
  });

  it("prints neither secret, nor any 16 characters of either, on either stream or in an argument", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team"] });
    const printed = [...result.out, ...result.err, ...result.calls.flatMap((call) => call.args)].join("\n");
    const secrets = result.calls.flatMap((call) => (call.input === undefined ? [] : [call.input]));
    expect(secrets).toHaveLength(2);
    // The search finds what is printed: the Worker's name, which is no secret.
    expect(printed).toContain("my-team");
    for (const secret of secrets)
      for (let start = 0; start + 16 <= secret.length; start += 1)
        expect(printed).not.toContain(secret.slice(start, start + 16));
  });

  it("gives Wrangler the package's Worker with the deployment's settings", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--owner-person-id", "alex", "--hold-limit-ms", "25000"],
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.config()).toEqual({
      compatibility_date: "2026-12-01",
      migrations: [],
      name: "my-team",
      main: join(result.at.packageFolder, "dist", "worker.js"),
      no_bundle: true,
      find_additional_modules: false,
      vars: { HOST_VERSION: "1.2.0", OWNER_PERSON_ID: "alex", RECEIVE_HOLD_LIMIT_MS: "25000" },
      observability: { enabled: true, redact_query_string: true, logs: { enabled: true, invocation_logs: false } },
      workers_dev: true,
    });
  });

  it("gives Wrangler the directory's class and migration from the package's settings, so an upgrade adds them (#420)", async () => {
    const at = folders();
    writeFileSync(join(at.packageFolder, "dist", "worker-settings.json"), JSON.stringify(workerSettings("1.2.0")));

    const result = await run({ args: ["deploy", "--name", "my-team"], at });

    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.config()).toMatchObject({
      durable_objects: {
        bindings: [
          { name: "WORKSPACE", class_name: "WorkspaceObject" },
          { name: "DIRECTORY", class_name: "DirectoryObject" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["WorkspaceObject"] },
        { tag: "v2", new_sqlite_classes: ["DirectoryObject"] },
      ],
    });
  });

  it("serves a domain given, and takes the address from it", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team", "--domain", "politburo.example.org"] });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.config()).toMatchObject({
      workers_dev: false,
      routes: [{ pattern: "politburo.example.org", custom_domain: true }],
    });
    expect(result.kept).toMatchObject({ domain: "politburo.example.org", address: "https://politburo.example.org" });
    expect(result.out.join("\n")).not.toContain("workers.dev address");
  });

  it("keeps both addresses and checks the API on upgrade", async () => {
    const at = folders();
    const args = ["deploy", "--name", "my-team"];
    const first = await run({ at, args: [...args, "--domain", "api.example.org", "--web-domain", "app.example.org"] });
    expect(first.code, first.err.join("\n")).toBe(0);
    const config = {
      vars: { WEB_ORIGIN: "https://app.example.org" },
      workers_dev: false,
      routes: [
        { pattern: "api.example.org", custom_domain: true },
        { pattern: "app.example.org", custom_domain: true },
      ],
    };
    expect(first.config()).toMatchObject(config);
    const asked: string[] = [];
    const upgrade = await run({
      at,
      args,
      version: "1.3.0",
      answer: (call) =>
        call[1] === "list" ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' } : DEPLOYED,
      fetch: async (url) => {
        asked.push(url);
        return new Response(null, { status: 404, headers: { "politburo-host-version": "1.2.0" } });
      },
    });
    expect(upgrade.code, upgrade.err.join("\n")).toBe(0);
    expect(asked).toEqual(["https://api.example.org/d/"]);
    expect(upgrade.config()).toMatchObject(config);
    expect(upgrade.kept).toMatchObject({ address: "https://api.example.org", webDomain: "app.example.org" });
    const collision = await run({ at, args: [...args, "--domain", "app.example.org"], version: "1.4.0" });
    expect(collision.code).toBe(1);
    expect(collision.calls).toEqual([]);
  });

  it("refuses the saved workers.dev address as the web domain before calling Wrangler", async () => {
    const at = folders();
    const args = ["deploy", "--name", "my-team"];
    const first = await run({ at, args, version: "1.0.0" });
    expect(first.code, first.err.join("\n")).toBe(0);
    expect(first.kept.address).toBe("https://my-team.example-account.workers.dev");
    const upgrade = await run({ at, args: [...args, "--web-domain", "my-team.example-account.workers.dev"] });
    expect(upgrade.code).toBe(1);
    expect(upgrade.err.join("\n")).toContain("Choose a --web-domain different from the API address.");
    expect(upgrade.calls).toEqual([]);
  });

  it("allows a separate web domain alongside workers.dev", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team", "--web-domain", "app.example.org"] });
    expect(result.code).toBe(0);
    expect(result.config()).toMatchObject({
      workers_dev: true,
      routes: [{ pattern: "app.example.org", custom_domain: true }],
      vars: { WEB_ORIGIN: "https://app.example.org" },
    });
  });

  it("runs Wrangler on settings of its own, in a folder of its own, never the one it was started in", async () => {
    // Wrangler reads a configuration and .env files from the folder it runs in, which could name another account.
    const result = await run({ args: ["deploy", "--name", "my-team"] });
    expect(result.code, result.err.join("\n")).toBe(0);
    const folder = join(result.at.home, "my-team");
    for (const call of result.calls) {
      expect(call.args, words(call)).toContain("--config");
      expect(call.cwd, words(call)).not.toBe(process.cwd());
    }
    const [list, ...rest] = result.calls;
    // The list runs before anything is kept, from settings in a folder removed after it.
    expect(list?.args.at(-1)).toBe(join(list?.cwd ?? "", "wrangler.json"));
    expect(existsSync(list?.cwd ?? folder)).toBe(false);
    // The rest read the deployment's settings, but run in one empty folder, removed after them, so a .env
    // beside the deployment is not read.
    const [deploy] = rest;
    expect(rest.map((call) => call.args.at(-1))).toEqual(rest.map(() => join(folder, "wrangler.json")));
    expect(deploy?.cwd).not.toBe(folder);
    expect(deploy?.cwd).not.toBe(list?.cwd);
    // Named after the Worker, since Wrangler names an account's first workers.dev subdomain after its folder.
    expect(basename(deploy?.cwd ?? "")).toBe("my-team");
    expect(rest.map((call) => call.cwd)).toEqual(rest.map(() => deploy?.cwd));
    expect(existsSync(deploy?.cwd ?? folder)).toBe(false);
  });

  it("reads the secrets' list from Wrangler's standard output alone, so a warning on its error stream changes nothing", async () => {
    const list = '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]';
    const result = await run({
      args: ["deploy", "--name", "my-team", "--take-over"],
      answer: (args) =>
        args[1] === "list"
          ? { code: 0, out: `▲ [WARNING] A warning of Wrangler's own.\n${list}`, stdout: list }
          : DEPLOYED,
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.calls.map(words)).toEqual(["secret list", "deploy --config"]);
  });

  it("says, without a domain, that moving the address later means reporting in again", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team"] });
    expect(result.out[1]).toContain("every session reports in again");
  });

  it("refuses a Worker of that name it keeps nothing of, and writes nothing", async () => {
    const listed: Answer = { code: 0, out: '[{"name":"DEPLOYMENT_SECRET","type":"secret_text"}]' };
    const result = await run({ args: ["deploy", "--name", "my-team"], answer: () => listed });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("--take-over");
    expect(result.calls.map(words)).toEqual(["secret list"]);
    expect(existsSync(join(result.at.home, "my-team"))).toBe(false);
  });

  it("takes such a Worker over with --take-over, setting only the secret it lacks", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--take-over"],
      answer: (args) =>
        args[1] === "list"
          ? {
              code: 0,
              out: 'Listing secrets\n[{"name":"DEPLOYMENT_SECRET","type":"secret_text"}]',
              stdout: '[{"name":"DEPLOYMENT_SECRET","type":"secret_text"}]',
            }
          : args[0] === "deploy"
            ? DEPLOYED
            : { code: 0, out: "" },
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.calls.map((call) => call.args.slice(0, 3).join(" "))).toEqual([
      "secret list --name",
      `deploy --config ${join(result.at.home, "my-team", "wrangler.json")}`,
      "secret put OWNER_TOKEN",
    ]);
  });

  it("sends the owner token to no address given now, taking a Worker over, since only a deploy records one", async () => {
    const at = folders();
    const file = join(at.home, "..", "kept-token");
    mkdirSync(join(at.home, ".."), { recursive: true });
    writeFileSync(file, `${"t".repeat(40)}\n`);
    const asked: string[] = [];
    const result = await run({
      at,
      args: [
        "deploy",
        "--name",
        "my-team",
        "--take-over",
        "--domain",
        "politburo.example.org",
        "--owner-token-file",
        file,
      ],
      answer: (args) => (args[1] === "list" ? { code: 0, out: '[{"name":"OWNER_TOKEN"}]' } : DEPLOYED),
      fetch: async (url) => {
        asked.push(url);
        return new Response(null, { status: 404, headers: { "politburo-host-version": "1.3.0" } });
      },
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(asked).toEqual([]);
  });

  it("asks the address an earlier deploy recorded, not a domain given now, sending the token there alone", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.0.0" })).code).toBe(0);
    const asked: string[] = [];
    const moved = await run({
      args: ["deploy", "--name", "my-team", "--domain", "politburo.exmaple.org"],
      at,
      version: "1.2.0",
      answer: (args) =>
        args[1] === "list" ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' } : DEPLOYED,
      fetch: async (url) => {
        asked.push(url);
        return new Response(null, { status: 404 });
      },
    });
    expect(moved.code, moved.err.join("\n")).toBe(0);
    expect(asked).toEqual(["https://my-team.example-account.workers.dev/d/"]);
  });

  it("keeps a domain's address only once its deploy worked, so a later run sends the token to no address a failed deploy named", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.0.0" })).code).toBe(0);
    const listed = { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' };
    const failed = await run({
      args: ["deploy", "--name", "my-team", "--domain", "politburo.example.org"],
      at,
      answer: (args) => (args[1] === "list" ? listed : { code: 1, out: "The domain is not on this account." }),
      fetch: async () => new Response(null, { status: 404 }),
    });
    expect(failed.code).toBe(1);
    expect(failed.kept).toMatchObject({
      domain: "politburo.example.org",
      address: "https://my-team.example-account.workers.dev",
    });

    const asked: string[] = [];
    const again = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) => (args[1] === "list" ? listed : DEPLOYED),
      fetch: async (url) => {
        asked.push(url);
        return new Response(null, { status: 404 });
      },
    });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(asked).toEqual(["https://my-team.example-account.workers.dev/d/"]);
    expect(again.kept).toMatchObject({ domain: "politburo.example.org", address: "https://politburo.example.org" });
  });

  it("keeps a token file given only once the deploy worked, so a later run reads no token from a file a failed deploy named", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at })).code).toBe(0);
    const file = join(at.home, "..", "another-token");
    writeFileSync(file, `${"u".repeat(40)}\n`);
    const listed = { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' };
    const failed = await run({
      args: ["deploy", "--name", "my-team", "--owner-token-file", file],
      at,
      answer: (args) => (args[1] === "list" ? listed : { code: 1, out: "Not deployed." }),
      fetch: async () => new Response(null, { status: 404 }),
    });
    expect(failed.code).toBe(1);
    expect(failed.kept).not.toHaveProperty("ownerTokenFile");

    const given = await run({
      args: ["deploy", "--name", "my-team", "--owner-token-file", file],
      at,
      answer: (args) => (args[1] === "list" ? listed : DEPLOYED),
      fetch: async () => new Response(null, { status: 404 }),
    });
    expect(given.code, given.err.join("\n")).toBe(0);
    expect(given.kept).toMatchObject({ ownerTokenFile: file });
  });

  it("refuses a token file that is a folder, calling no Wrangler", async () => {
    const at = folders();
    const file = join(at.home, "..", "a-folder");
    mkdirSync(file, { recursive: true });
    const result = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", file] });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain(`${file} is not a file, so it holds no owner token.`);
    expect(result.calls).toEqual([]);
  });

  it("sends the owner token to no address when no Worker of that name exists", async () => {
    const at = folders();
    const file = join(at.home, "..", "kept-token");
    mkdirSync(join(at.home, ".."), { recursive: true });
    writeFileSync(file, `${"t".repeat(40)}\n`);
    const asked: string[] = [];
    const result = await run({
      at,
      args: ["deploy", "--name", "my-team", "--domain", "politburo.example.org", "--owner-token-file", file],
      fetch: async (url) => {
        asked.push(url);
        return new Response(null, { status: 404 });
      },
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(asked).toEqual([]);
  });

  it("stops, writing nothing, when Wrangler cannot say whether the Worker exists", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team"],
      answer: () => ({ code: 1, out: "Not logged in." }),
    });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("Not logged in.");
    expect(existsSync(join(result.at.home, "my-team"))).toBe(false);
  });

  /** A first run whose secret list fails saying `out`, and whether it went on to deploy. */
  async function deploysAfter(out: string): Promise<boolean> {
    const result = await run({
      args: ["deploy", "--name", "my-team"],
      answer: (args) =>
        args[1] === "list" ? { code: 1, out, stdout: "\n" } : args[0] === "deploy" ? DEPLOYED : SECRET_SET,
    });
    expect(result.code === 0, result.err.join("\n")).toBe(result.calls.some((call) => call.args[0] === "deploy"));
    return result.code === 0;
  }

  it("reads as no Worker only Wrangler's own line naming this Worker, its colours taken out", async () => {
    expect(await deploysAfter(NO_WORKER.out)).toBe(true);
    expect(await deploysAfter(stripVTControlCharacters(NO_WORKER.out))).toBe(true);
    // Another Worker's name, and one this name begins, are another Worker's not-found.
    expect(await deploysAfter(NO_WORKER.out.replace('"my-team"', '"other-team"'))).toBe(false);
    expect(await deploysAfter(NO_WORKER.out.replace('"my-team"', '"my-team-2"'))).toBe(false);
    expect(await deploysAfter(NO_WORKER.out.replace('"my-team"', '"my"'))).toBe(false);
    // The name inside another sentence, or the line with more on it, is not Wrangler's line.
    expect(await deploysAfter('✘ [ERROR] Could not tell whether Worker "my-team" not found. was meant.')).toBe(false);
    expect(await deploysAfter('✘ [ERROR] Worker "my-team" not found. Retrying.')).toBe(false);
    expect(await deploysAfter('Worker "my-team" not found.')).toBe(false);
  });

  it("refuses the platform's code 10007 alone, which the pinned Wrangler never prints for a missing Worker", async () => {
    expect(
      await deploysAfter(
        "✘ [ERROR] A request to the Cloudflare API failed. This Worker does not exist on your account. [code: 10007]",
      ),
    ).toBe(false);
  });

  it("refuses an account the credential cannot read, as the pinned Wrangler says it", async () => {
    const said =
      "✘ [ERROR] A request to the Cloudflare API (/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-team/secrets) failed.\n\n  Authentication error [code: 10000]\n";
    expect(await deploysAfter(said)).toBe(false);
  });

  it("says so when a Worker deployed from this home before is not in the account now, and makes a new one", async () => {
    const at = folders();
    const line = "was deployed from this home before";
    const first = await run({ args: ["deploy", "--name", "my-team"], at });
    expect(first.code).toBe(0);
    expect(first.out.join("\n")).not.toContain(line);
    expect(first.kept.address).toBe("https://my-team.example-account.workers.dev");
    // Made again in another account, whose workers.dev address is its own.
    const elsewhere: Answer = { ...DEPLOYED, out: DEPLOYED.out.replace("example-account", "other-account") };
    const again = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list" ? NO_WORKER : args[0] === "deploy" ? elsewhere : SECRET_SET,
    });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(again.kept.address).toBe("https://my-team.other-account.workers.dev");
    expect(again.out.join("\n")).toContain("at https://my-team.other-account.workers.dev.");
    expect(again.out.filter((said) => said.includes(line))).toEqual([
      `A Worker named my-team was deployed from this home before, as ${again.at.home}/my-team/deployment.json records, and is not on the account this login reaches, so a new one is made. It starts with no workspaces and a new DEPLOYMENT_SECRET, so no session of the one before can use it.`,
    ]);
    // The new Worker is deployed and given both secrets, as on a first run.
    expect(again.calls.map((call) => call.args.slice(0, 3).join(" "))).toEqual([
      "secret list --name",
      `deploy --config ${again.at.home}/my-team/wrangler.json`,
      "secret put DEPLOYMENT_SECRET",
      "secret put OWNER_TOKEN",
    ]);
    // A Worker the account still holds is not met with the line.
    const listed = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' }
          : args[0] === "deploy"
            ? DEPLOYED
            : SECRET_SET,
    });
    expect(listed.code, listed.err.join("\n")).toBe(0);
    expect(listed.out.join("\n")).not.toContain(line);
  });

  it("says the earlier file is still kept when a later run cannot write it", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.0.0" })).code).toBe(0);
    const kept = join(at.home, "my-team", "deployment.json");
    const before = readFileSync(kept, "utf8");
    // A folder where the write goes beside the file makes it fail, as a full disk would, and leaves the file whole.
    mkdirSync(`${kept}.next`);
    const listed = { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' };
    const err: string[] = [];
    const ran = run({
      args: ["deploy", "--name", "my-team"],
      at,
      err,
      answer: (args) => (args[1] === "list" ? listed : DEPLOYED),
    });
    await expect(ran).rejects.toThrow();
    expect(readFileSync(kept, "utf8")).toBe(before);
    expect(err.join("\n")).toContain(`The deployment's file is kept, at ${kept}.`);
  });

  it("keeps nothing when the folder the steps run in cannot be made", async () => {
    const at = folders();
    const earlier = process.env.TMPDIR;
    try {
      // The list makes a folder of its own first; the steps' folder is made after it, so the place for
      // temporary folders is taken away once the list has answered.
      const ran = run({
        args: ["deploy", "--name", "my-team"],
        at,
        answer: (args) => {
          if (args[0] === "secret" && args[1] === "list") {
            process.env.TMPDIR = join(at.home, "no-such-folder");
            return NO_WORKER;
          }
          return args[0] === "deploy" ? DEPLOYED : SECRET_SET;
        },
      });
      await expect(ran).rejects.toThrow(/ENOENT/);
    } finally {
      if (earlier === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = earlier;
    }
    expect(existsSync(join(at.home, "my-team", "deployment.json"))).toBe(false);
  });

  it("keeps no address for a Worker made again whose deploy fails, so the next run reads the new one's", async () => {
    const at = folders();
    const first = await run({ args: ["deploy", "--name", "my-team"], at });
    expect(first.kept.address).toBe("https://my-team.example-account.workers.dev");
    // Not found, then made in another account by a deploy that fails after Wrangler made the Worker.
    const failed = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? NO_WORKER
          : args[0] === "deploy"
            ? { code: 1, out: "fault" }
            : SECRET_SET,
    });
    expect(failed.code).toBe(1);
    expect(failed.kept).toBeDefined();
    expect(Object.hasOwn(failed.kept ?? {}, "address")).toBe(false);
    // The Worker is listed now, and its deploy prints the other account's address.
    const elsewhere: Answer = { ...DEPLOYED, out: DEPLOYED.out.replace("example-account", "other-account") };
    const again = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? { code: 0, out: "[]" }
          : args[0] === "deploy"
            ? elsewhere
            : SECRET_SET,
    });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(again.kept.address).toBe("https://my-team.other-account.workers.dev");
    expect(again.out.join("\n")).toContain("POLITBURO_URL=https://my-team.other-account.workers.dev ");
    expect(again.out.join("\n")).not.toContain("example-account");
  });

  it("keeps no workers.dev address for a Worker made again with a domain given for the first time, whose deploy fails", async () => {
    const at = folders();
    const first = await run({ args: ["deploy", "--name", "my-team"], at });
    expect(first.kept.address).toBe("https://my-team.example-account.workers.dev");
    const failed = await run({
      args: ["deploy", "--name", "my-team", "--domain", "politburo.example.org"],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? NO_WORKER
          : args[0] === "deploy"
            ? { code: 1, out: "fault" }
            : SECRET_SET,
    });
    expect(failed.code).toBe(1);
    expect(failed.kept.domain).toBe("politburo.example.org");
    expect(Object.hasOwn(failed.kept ?? {}, "address")).toBe(false);
  });

  it("keeps a person's own domain for a Worker made again there", async () => {
    const at = folders();
    const first = await run({ args: ["deploy", "--name", "my-team", "--domain", "politburo.example.org"], at });
    expect(first.code, first.err.join("\n")).toBe(0);
    expect(first.kept.address).toBe("https://politburo.example.org");
    const elsewhere: Answer = { ...DEPLOYED, out: DEPLOYED.out.replace("example-account", "other-account") };
    const again = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list" ? NO_WORKER : args[0] === "deploy" ? elsewhere : SECRET_SET,
    });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(again.out.join("\n")).toContain("was deployed from this home before");
    expect(again.kept.address).toBe("https://politburo.example.org");
    expect(again.out.join("\n")).toContain("at https://politburo.example.org.");
  });

  it("does not say a Worker was deployed before when the run before kept its file and failed to deploy", async () => {
    const at = folders();
    const failed = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) => (args[0] === "deploy" ? { code: 1, out: "fault" } : NO_WORKER),
    });
    expect(failed.code).toBe(1);
    expect(failed.kept).toBeDefined();
    const again = await run({ args: ["deploy", "--name", "my-team"], at });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(again.out.join("\n")).not.toContain("was deployed from this home before");
  });
});

describe("a run that fails midway", () => {
  it("says what exists when the deploy fails, and a second run finishes", async () => {
    const at = folders();
    const failed = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) => (args[0] === "deploy" ? { code: 1, out: "Authentication error" } : NO_WORKER),
    });
    expect(failed.code).toBe(1);
    expect(failed.err.join("\n")).toContain("is kept, at");
    expect(failed.err.join("\n")).toContain(
      "The Worker is not deployed. DEPLOYMENT_SECRET is not set. OWNER_TOKEN is not set.",
    );
    expect(failed.kept).not.toHaveProperty("version");
    const again = await run({ args: ["deploy", "--name", "my-team"], at });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(again.kept).toMatchObject({ version: "1.2.0" });
  });

  it("keeps the token's file when setting the token fails, and sets the same token on the next run", async () => {
    const at = folders();
    const failed = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[1] === "list"
          ? NO_WORKER
          : args[0] === "deploy"
            ? DEPLOYED
            : args[2] === "OWNER_TOKEN"
              ? { code: 1, out: "fault" }
              : { code: 0, out: "" },
    });
    expect(failed.code).toBe(1);
    expect(failed.err.join("\n")).toContain(
      "DEPLOYMENT_SECRET is set. OWNER_TOKEN is not set, and its token is kept in",
    );
    const token = readFileSync(join(at.home, "my-team", "owner-token"), "utf8").trim();
    const again = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[1] === "list"
          ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET","type":"secret_text"}]' }
          : args[0] === "deploy"
            ? DEPLOYED
            : { code: 0, out: "" },
    });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(again.calls.at(-1)).toMatchObject({
      args: [
        "secret",
        "put",
        "OWNER_TOKEN",
        "--name",
        "my-team",
        "--config",
        join(at.home, "my-team", "wrangler.json"),
      ],
      input: token,
    });
  });

  it("says what exists when a step after the deploy faults, and lets the fault through", async () => {
    const at = folders();
    const err: string[] = [];
    const failed = run({
      args: ["deploy", "--name", "my-team"],
      at,
      err,
      answer: (args) => {
        if (args[1] === "put") throw new Error("Wrangler could not be started");
        return args[1] === "list" ? NO_WORKER : DEPLOYED;
      },
    });
    await expect(failed).rejects.toThrow("Wrangler could not be started");
    expect(err.join("\n")).toContain("The Worker is deployed. DEPLOYMENT_SECRET is not set.");
  });

  it("keeps the owner token file it was given, though setting the token failed, and sets that token on a plain later run", async () => {
    const at = folders();
    const file = join(at.home, "..", "elsewhere-token");
    mkdirSync(join(at.home, ".."), { recursive: true });
    const first = await run({
      args: ["deploy", "--name", "my-team", "--owner-token-file", file],
      at,
      answer: (args) =>
        args[1] === "list"
          ? NO_WORKER
          : args[0] === "deploy"
            ? DEPLOYED
            : args[2] === "OWNER_TOKEN"
              ? { code: 1, out: "fault" }
              : { code: 0, out: "" },
    });
    expect(first.code).toBe(1);
    // Kept once the Worker is deployed, before the token is set, so a plain run that finishes the job sets
    // the token the person kept from this file, not a second one.
    expect(first.kept).toMatchObject({ ownerTokenFile: file });
    const token = readFileSync(file, "utf8").trim();
    const again = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      answer: (args) =>
        args[1] === "list"
          ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"}]' }
          : args[0] === "deploy"
            ? DEPLOYED
            : { code: 0, out: "" },
    });
    expect(again.code, again.err.join("\n")).toBe(0);
    expect(again.calls.at(-1)?.input).toBe(token);
    expect(existsSync(join(at.home, "my-team", "owner-token"))).toBe(false);
    expect(again.out.join("\n")).toContain(`the owner token in ${file}`);
  });

  it("refuses a kept file whose values the options would refuse, calling no Wrangler", async () => {
    for (const change of [
      { holdLimitMs: 0 },
      { holdLimitMs: 1.5e3 + 0.5 },
      { ownerPersonId: "" },
      { domain: "https://politburo.example.org" },
      { webDomain: "bad/path" },
      { address: "politburo.example.org" },
      { name: "another-team" },
    ]) {
      const at = folders();
      mkdirSync(join(at.home, "my-team"), { recursive: true });
      const kept = {
        name: "my-team",
        ownerPersonId: "owner",
        observability: { enabled: true },
        ...change,
      };
      writeFileSync(join(at.home, "my-team", "deployment.json"), JSON.stringify(kept));
      const result = await run({ args: ["deploy", "--name", "my-team"], at });
      expect(result.code, JSON.stringify(change)).toBe(1);
      expect(result.err.join("\n"), JSON.stringify(change)).toContain("is not a deployment's file");
      expect(result.calls, JSON.stringify(change)).toEqual([]);
    }
  });

  it("refuses, before calling Wrangler, an owner token file in a folder that does not exist", async () => {
    const at = folders();
    const missing = join(at.home, "..", "nowhere", "owner-token");
    const result = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", missing] });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.kept).toBeUndefined();
    expect(result.err.join("\n")).toContain("no folder");
  });

  it("refuses, before calling Wrangler, an owner token file whose folder is a file", async () => {
    const at = folders();
    const parent = join(at.home, "..", "a-file");
    mkdirSync(join(at.home, ".."), { recursive: true });
    writeFileSync(parent, "not a folder\n");
    const result = await run({
      at,
      args: ["deploy", "--name", "my-team", "--owner-token-file", join(parent, "token")],
    });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.kept).toBeUndefined();
    const given = join(parent, "token");
    expect(result.err).toEqual([
      `The file given with --owner-token-file (starting ${given.slice(0, 8)}, ${given.length} characters) is under a file, not a folder, so the owner token could not be kept there.`,
    ]);
  });

  it("keeps a new token file given in place of the one kept, once the deploy has worked", async () => {
    const at = folders();
    const before = join(at.home, "..", "token-before");
    const after = join(at.home, "..", "token-after");
    mkdirSync(join(at.home, ".."), { recursive: true });
    const first = await run({ args: ["deploy", "--name", "my-team", "--owner-token-file", before], at });
    expect(first.code, first.err.join("\n")).toBe(0);
    expect(first.kept).toMatchObject({ ownerTokenFile: before });
    // OWNER_TOKEN removed in the account to replace it, and a new file given for the new token.
    const moved = await run({
      args: ["deploy", "--name", "my-team", "--owner-token-file", after],
      at,
      answer: (args) =>
        args[1] === "list"
          ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"}]' }
          : args[0] === "deploy"
            ? DEPLOYED
            : { code: 0, out: "" },
    });
    expect(moved.code, moved.err.join("\n")).toBe(0);
    expect(moved.calls.at(-1)?.input).toBe(readFileSync(after, "utf8").trim());
    expect(moved.kept).toMatchObject({ ownerTokenFile: after });
    expect(moved.out.join("\n")).toContain(`the owner token in ${after}`);
  });

  it("refuses an owner token pasted as the token file's path, before anything, naming it by its start and length", async () => {
    const at = folders();
    const token = "pbo_0123456789abcdef0123456789abcdef0123456789abcdef";
    const folder = join(at.home, "..", "pasted");
    mkdirSync(folder, { recursive: true });
    const given = join(folder, token);
    // Run again as the person might, and as a dry run: each is refused alike, so no file is ever named after it.
    for (const extra of [[], [], ["--dry-run"]]) {
      const result = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", given, ...extra] });
      expect(result.code).toBe(1);
      expect(result.calls).toEqual([]);
      expect(result.kept).toBeUndefined();
      expect(result.err).toEqual([
        `The file given with --owner-token-file (starting ${given.slice(0, 8)}, ${given.length} characters) does not exist, and its name reads as an owner token, not a path. Give the path of the file to keep the token in, with a name shorter than 32 characters.`,
      ]);
      const written = [...result.out, ...result.err].join("\n");
      for (let start = 0; start + 16 <= token.length; start += 1)
        expect(written).not.toContain(token.slice(start, start + 16));
    }
    expect(readdirSync(folder)).toEqual([]);
    expect(existsSync(join(at.home, "my-team"))).toBe(false);
  });

  it("refuses an owner token pasted with a space after it, the name trimmed, at 32 characters", async () => {
    const at = folders();
    const token = "pbo_0123456789abcdef0123456789ab";
    expect(token).toHaveLength(32);
    const folder = join(at.home, "..", "pasted");
    mkdirSync(folder, { recursive: true });
    const given = join(folder, `${token} `);
    const result = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", given] });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.kept).toBeUndefined();
    expect(result.err.join("\n")).toContain("its name reads as an owner token, not a path");
    const written = [...result.out, ...result.err].join("\n");
    for (let start = 0; start + 16 <= token.length; start += 1)
      expect(written).not.toContain(token.slice(start, start + 16));
    expect(readdirSync(folder)).toEqual([]);
  });

  it("takes a new file of 31 characters as the file it names, and refuses one of 32", async () => {
    const at = folders();
    const folder = join(at.home, "..", "bound");
    mkdirSync(folder, { recursive: true });
    const under = join(folder, "a".repeat(31));
    const taken = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", under] });
    expect(taken.code, taken.err.join("\n")).toBe(0);
    expect(taken.kept).toMatchObject({ ownerTokenFile: under });
    expect(existsSync(under)).toBe(true);
    const at32 = folders();
    const refused = await run({
      at: at32,
      args: ["deploy", "--name", "my-team", "--owner-token-file", join(folder, "a".repeat(32))],
    });
    expect(refused.code).toBe(1);
    expect(refused.calls).toEqual([]);
    expect(refused.err.join("\n")).toContain("its name reads as an owner token, not a path");
    expect(readdirSync(folder)).toEqual(["a".repeat(31)]);
  });

  it("names a token holding a slash, pasted as the path, by its start and length alone", async () => {
    const at = folders();
    // As `openssl rand -base64 32` may give: its last part, after the slash, is too short to read as a token.
    const token = "q3Rk8vZp1Lm0Xc7Wn2Yt5/Ub4Hs9Ja6Ge3Df0Kq8Pw=";
    const result = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", token] });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.kept).toBeUndefined();
    expect(result.err).toEqual([
      `The file given with --owner-token-file (starting ${token.slice(0, 8)}, ${token.length} characters) is in no folder that exists, so the owner token could not be kept there.`,
    ]);
    const written = [...result.out, ...result.err].join("\n");
    for (let start = 0; start + 16 <= token.length; start += 1)
      expect(written).not.toContain(token.slice(start, start + 16));
  });

  it("keeps the file kept before when a file given holds nothing and the token is already set", async () => {
    const at = folders();
    const kept = join(at.home, "..", "token-kept");
    mkdirSync(join(at.home, ".."), { recursive: true });
    const first = await run({ args: ["deploy", "--name", "my-team", "--owner-token-file", kept], at });
    expect(first.code, first.err.join("\n")).toBe(0);
    const mistyped = join(at.home, "..", "token-kpet");
    const slip = await run({
      args: ["deploy", "--name", "my-team", "--owner-token-file", mistyped],
      at,
      answer: (args) =>
        args[1] === "list"
          ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' }
          : args[0] === "deploy"
            ? DEPLOYED
            : { code: 0, out: "" },
    });
    expect(slip.code, slip.err.join("\n")).toBe(0);
    expect(slip.out.join("\n")).toContain(`${mistyped} holds no copy of it`);
    expect(existsSync(mistyped)).toBe(false);
    expect(slip.kept).toMatchObject({ ownerTokenFile: kept });
  });

  it("takes a file of a token's length that already exists as the file it names", async () => {
    const at = folders();
    const folder = join(at.home, "..", "long-name");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "a".repeat(40));
    writeFileSync(file, `${"t".repeat(43)}\n`);
    const result = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", file] });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.kept).toMatchObject({ ownerTokenFile: file });
  });

  it("refuses, before calling Wrangler, an owner token file that holds no token", async () => {
    const at = folders();
    const file = join(at.home, "..", "short-token");
    mkdirSync(join(at.home, ".."), { recursive: true });
    writeFileSync(file, "too short\n");
    const result = await run({ at, args: ["deploy", "--name", "my-team", "--owner-token-file", file] });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.kept).toBeUndefined();
    expect(result.err.join("\n")).toContain("32 visible characters");
    // The refusal names the file, never what it holds.
    expect(result.err.join("\n")).not.toContain("too short");
  });

  it("warns when the token is set and no copy is kept", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--take-over"],
      answer: (args) =>
        args[1] === "list"
          ? { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' }
          : args[0] === "deploy"
            ? DEPLOYED
            : { code: 0, out: "" },
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.out.join("\n")).toContain("holds no copy of it");
    // Nothing after the warning says the token is in a file that does not exist.
    expect(result.out.join("\n")).not.toContain("the owner token in");
    expect(result.out.join("\n")).not.toContain("the token in that file");
  });
});

describe("two runs at once", () => {
  it("stops a second run while the first holds the lock, before it lists the secrets", async () => {
    const at = folders();
    let second: Awaited<ReturnType<typeof run>> | undefined;
    const first = await run({
      at,
      args: ["deploy", "--name", "my-team"],
      answer: async (args) => {
        if (args[1] === "list") {
          // The second run starts while the first is between its list of secrets and its writes.
          second = await run({ at, args: ["deploy", "--name", "my-team"] });
          return NO_WORKER;
        }
        return args[0] === "deploy" ? DEPLOYED : SECRET_SET;
      },
    });
    expect(first.code).toBe(0);
    expect(first.calls.map(words)).toEqual(["secret list", "deploy --config", "secret put", "secret put"]);
    expect(second?.code).toBe(1);
    expect(second?.calls).toEqual([]);
    const lock = join(at.home, "my-team", "deploy.lock");
    expect(second?.err).toEqual([
      `A deploy of my-team holds the lock ${lock}. Either another deploy of it is running from this machine, as process ${process.pid}, which the lock records, or one was cut off, as Ctrl-C or a killed run leaves the lock. Run again once a running deploy has ended; if none is running, remove ${lock} and run again.`,
    ]);
    expect(existsSync(join(at.home, "my-team", "deploy.lock"))).toBe(false);
  });

  it("lets go of the lock when a run fails, and when it faults, so the next run goes on", async () => {
    const at = folders();
    const lock = join(at.home, "my-team", "deploy.lock");
    const failed = await run({
      at,
      args: ["deploy", "--name", "my-team"],
      answer: (args) => (args[1] === "list" ? NO_WORKER : { code: 1, out: "✘ [ERROR] deploy failed" }),
    });
    expect(failed.code).toBe(1);
    expect(existsSync(lock)).toBe(false);
    const faulted = run({
      at,
      args: ["deploy", "--name", "my-team"],
      err: [],
      answer: (args) => {
        if (args[0] === "deploy") throw new Error("Wrangler could not be started");
        return NO_WORKER;
      },
    });
    await expect(faulted).rejects.toThrow("Wrangler could not be started");
    expect(existsSync(lock)).toBe(false);
    expect((await run({ at, args: ["deploy", "--name", "my-team"] })).code).toBe(0);
  });

  it("stops at a lock already there, naming the file and the process it records, and leaves it", async () => {
    const at = folders();
    mkdirSync(join(at.home, "my-team"), { recursive: true });
    const lock = join(at.home, "my-team", "deploy.lock");
    for (const [text, holder] of [
      ['{"pid":4242}\n', "as process 4242, which the lock records"],
      ["{}\n", "though the lock records no process"],
      ["not json", "though the lock records no process"],
      ['{"pid":-1}\n', "though the lock records no process"],
    ] as const) {
      writeFileSync(lock, text);
      const result = await run({ at, args: ["deploy", "--name", "my-team"] });
      expect(result.code).toBe(1);
      expect(result.calls).toEqual([]);
      expect(result.err).toEqual([
        `A deploy of my-team holds the lock ${lock}. Either another deploy of it is running from this machine, ${holder}, or one was cut off, as Ctrl-C or a killed run leaves the lock. Run again once a running deploy has ended; if none is running, remove ${lock} and run again.`,
      ]);
      expect(readFileSync(lock, "utf8")).toBe(text);
    }
  });
});

describe("a later run", () => {
  const secretsSet: Answer = { code: 0, out: '[{"name":"DEPLOYMENT_SECRET"},{"name":"OWNER_TOKEN"}]' };
  const answer = (args: readonly string[]): Answer => (args[1] === "list" ? secretsSet : DEPLOYED);

  it("refuses an older package than the one last deployed, unless given --older", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.2.0" })).code).toBe(0);
    const older = await run({ args: ["deploy", "--name", "my-team"], at, version: "1.2.0-rc.1", answer });
    expect(older.code).toBe(1);
    expect(older.err.join("\n")).toContain("older than 1.2.0");
    expect(older.calls).toEqual([]);
    const forced = await run({ args: ["deploy", "--name", "my-team", "--older"], at, version: "1.2.0-rc.1", answer });
    expect(forced.code, forced.err.join("\n")).toBe(0);
    expect(forced.kept).toMatchObject({ version: "1.2.0-rc.1" });
  });

  it("refuses an older package than the Worker says it runs, asking with the owner token", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.0.0" })).code).toBe(0);
    const token = readFileSync(join(at.home, "my-team", "owner-token"), "utf8").trim();
    const asked: { url: string; authorization?: string }[] = [];
    const fetch: DeployIo["fetch"] = async (url, init) => {
      // Another machine may have enabled a web origin since these settings were saved.
      if (new URL(url).pathname === "/") return Response.redirect("https://app.example.org/", 302);
      asked.push({
        url,
        ...(init.headers.authorization === undefined ? {} : { authorization: init.headers.authorization }),
      });
      return new Response(null, { status: 404, headers: { "politburo-host-version": "1.3.0" } });
    };
    const older = await run({ args: ["deploy", "--name", "my-team"], at, version: "1.2.0", answer, fetch });
    expect(older.code).toBe(1);
    expect(older.err.join("\n")).toContain("older than 1.3.0, the version the Worker says it runs");
    expect(asked).toEqual([{ url: "https://my-team.example-account.workers.dev/d/", authorization: `Owner ${token}` }]);
    expect(older.calls.map(words)).toEqual(["secret list"]);
  });

  it("waits for the Worker's version as long as its bound, and then goes on by the version kept", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.0.0" })).code).toBe(0);
    let asked: () => void = () => {};
    const askedNow = new Promise<void>((resolve) => {
      asked = resolve;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = run({
        args: ["deploy", "--name", "my-team"],
        at,
        version: "1.1.0",
        answer,
        fetch: (_url, init) => {
          asked();
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
      });
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await askedNow;
      await vi.advanceTimersByTimeAsync(VERSION_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result.code, result.err.join("\n")).toBe(0);
      expect(result.calls.map(words)).toEqual(["secret list", "deploy --config"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says, when an upgrade's deploy fails, that the Worker still runs what an earlier deploy put there", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.0.0" })).code).toBe(0);
    const failed = await run({
      args: ["deploy", "--name", "my-team"],
      at,
      version: "1.1.0",
      answer: (args) => (args[1] === "list" ? secretsSet : { code: 1, out: "✘ [ERROR] it did not go" }),
    });
    expect(failed.code).toBe(1);
    const said = failed.err.join("\n");
    expect(said).toContain("This package is not deployed: the Worker runs what an earlier deploy put there.");
    expect(said).not.toContain("The Worker is deployed.");
  });

  it("adds missing query redaction on upgrade without changing other settings or turning on logging", async () => {
    for (const observability of [
      undefined,
      { enabled: false },
      { enabled: true, head_sampling_rate: 0.25, logs: { enabled: false }, traces: { enabled: true } },
      { enabled: false, redact_query_string: true },
    ]) {
      const at = folders();
      const args = ["deploy", "--name", "my-team"];
      const first = await run({ args, at });
      const path = join(at.home, "my-team", "deployment.json");
      writeFileSync(path, JSON.stringify({ ...first.kept, observability }));
      const next = await run({ args, at, answer });
      expect(next.code, next.err.join("\n")).toBe(0);
      const expected = { ...(observability ?? { enabled: false }), redact_query_string: true };
      expect(next.config().observability).toEqual(expected);
      expect(next.kept.observability).toEqual(expected);
      expect(next.out.join(" ").includes("Added redact_query_string")).toBe(
        observability?.redact_query_string !== true,
      );
    }
  });

  it("refuses an explicit false before calling Wrangler or changing saved settings", async () => {
    const at = folders();
    const args = ["deploy", "--name", "my-team"];
    const first = await run({ args, at });
    const path = join(at.home, "my-team", "deployment.json");
    const saved = JSON.stringify({ ...first.kept, observability: { enabled: false, redact_query_string: false } });
    writeFileSync(path, saved);
    const next = await run({ args, at, answer });
    expect(next.code).toBe(1);
    expect(next.calls).toEqual([]);
    expect(next.err.join(" ")).toMatch(/one-use query value.*redact_query_string.*true.*remove/);
    expect(readFileSync(path, "utf8")).toBe(saved);
  });

  it("deploys a newer package and sets no secret already set", async () => {
    const at = folders();
    expect((await run({ args: ["deploy", "--name", "my-team"], at, version: "1.0.0" })).code).toBe(0);
    const newer = await run({ args: ["deploy", "--name", "my-team"], at, version: "1.1.0", answer });
    expect(newer.code, newer.err.join("\n")).toBe(0);
    expect(newer.calls.map(words)).toEqual(["secret list", "deploy --config"]);
    expect(newer.kept).toMatchObject({ version: "1.1.0", address: "https://my-team.example-account.workers.dev" });
  });
});

describe("a dry run", () => {
  it("asks Wrangler to build without deploying, and keeps nothing", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--dry-run"],
      answer: () => ({ code: 0, out: "--dry-run: exiting now." }),
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.args.slice(0, 3)).toEqual(["deploy", "--dry-run", "--config"]);
    // Its first line comes before Wrangler starts, and its last once Wrangler has built the Worker.
    expect(result.calls[0]?.printed).toEqual([
      "Building @politburo/host-cloudflare 1.2.0 as my-team with Wrangler, without deploying it.",
      "Added redact_query_string: true to protect one-use browser sign-in links.",
    ]);
    expect(result.out.at(-1)).toBe("Built @politburo/host-cloudflare 1.2.0 as my-team, without deploying it.");
    expect(existsSync(result.at.home)).toBe(false);
  });
});

describe("the command line", () => {
  it.each([
    [[], "The one command is deploy."],
    [["deploy"], "Give --name"],
    [["deploy", "--name", "My_Team"], "--name is not a Worker's name"],
    [["deploy", "--name", "team-"], "--name is not a Worker's name"],
    [["deploy", "--name", "my-team", "--domain", "https://x.example.org"], "--domain is not a host name"],
    [["deploy", "--name", "my-team", "--web-domain", "https://app.example.org"], "--web-domain is not a host name"],
    // The Worker's own bounds, which the command keeps as numbers of its own so that its bundle holds no core.
    [["deploy", "--name", "my-team", "--hold-limit-ms", String(HOLD_LIMIT_MIN - 1)], "--hold-limit-ms"],
    [["deploy", "--name", "my-team", "--hold-limit-ms", String(HOLD_LIMIT_MAX + 1)], "--hold-limit-ms"],
    [["deploy", "--name", "my-team", "--hold-limit-ms", "1e4"], "--hold-limit-ms"],
    [["deploy", "--name", "my-team", "--owner-person-id", "a b"], "--owner-person-id"],
    [["deploy", "--name", "my-team", "--older", "--dry-run"], "--older deploys"],
  ])("refuses %j with a usage error", async (args, message) => {
    const result = await run({ args });
    expect(result.code).toBe(2);
    expect(result.err[0]).toContain(message);
    expect(result.calls).toEqual([]);
  });

  it("takes the hold limit's bounds themselves", async () => {
    for (const ms of [String(HOLD_LIMIT_MIN), String(HOLD_LIMIT_MAX)])
      expect((await run({ args: ["deploy", "--name", "my-team", "--hold-limit-ms", ms] })).code).toBe(0);
  });

  it("never repeats an argument it cannot read, which may be a secret given by mistake", async () => {
    const pasted = "pb1.0123456789abcdef0123456789abcdef";
    for (const args of [
      ["deploy", pasted],
      ["deploy", "--name", "my-team", `--${pasted}`],
    ]) {
      const result = await run({ args });
      expect(result.code).toBe(2);
      expect(result.err.join("\n")).not.toContain(pasted.slice(4, 20));
    }
  });
});

describe("where deployments are kept", () => {
  it("is under XDG_CONFIG_HOME when that names a folder, and ~/.config otherwise", () => {
    expect(configHome({ XDG_CONFIG_HOME: "/x/config" }, "/home/a")).toBe("/x/config/politburo");
    expect(configHome({ XDG_CONFIG_HOME: "relative" }, "/home/a")).toBe("/home/a/.config/politburo");
    expect(configHome({}, "/home/a")).toBe("/home/a/.config/politburo");
  });
});

describe("help", () => {
  const OPTIONS = [
    "--name <worker>",
    "--domain <host>",
    "--web-domain <host>",
    "--owner-person-id <id>",
    "--hold-limit-ms <ms>",
    "--owner-token-file <path>",
    "--tell-webhook-file <path>",
    "--dry-run",
    "--older",
    "--take-over",
    "--show-wrangler",
    "--help",
  ];

  it.each([[["--help"]], [["deploy", "--help"]], [["deploy", "--name", "my-team", "--help"]]])(
    "%j prints the usage line and every option with a line of its own, and ends with 0",
    async (args) => {
      const result = await run({ args });
      expect(result.code).toBe(0);
      expect(result.err).toEqual([]);
      expect(result.calls).toEqual([]);
      const lines = result.out.join("\n").split("\n");
      expect(lines[0]).toMatch(/^usage: deploy --name <worker> /);
      for (const option of OPTIONS) {
        const line = lines.find((each) => each.trimStart().startsWith(`${option}  `));
        expect(line, option).toMatch(/\S+\s{2,}\S.*\.$/);
      }
      expect(lines.filter((line) => line.trimStart().startsWith("--"))).toHaveLength(OPTIONS.length);
    },
  );

  it("names every option in the usage line a usage error prints", async () => {
    const result = await run({ args: ["deploy"] });
    for (const option of OPTIONS) expect(result.err[1]).toContain(option);
  });
});

describe("Wrangler's own output", () => {
  const WRANGLER_SAID = "Wrangler's own words, such as its notice about telemetry";
  const saying = (args: readonly string[]): Answer => {
    if (args[0] === "secret" && args[1] === "list") return { ...NO_WORKER, out: `${WRANGLER_SAID}\n${NO_WORKER.out}` };
    if (args[0] === "deploy") return { code: 0, out: `${WRANGLER_SAID}\n${DEPLOYED.out}` };
    return { code: 0, out: `${WRANGLER_SAID}\n✨ Success! Uploaded secret` };
  };

  it("is not shown for a run that works, which says only its own lines", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team"], answer: saying });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.calls.map((call) => call.show)).toEqual([false, false, false, false]);
    expect([...result.out, ...result.err].join("\n")).not.toContain(WRANGLER_SAID);
    // The address is still read from what Wrangler said.
    expect(result.kept.address).toBe("https://my-team.example-account.workers.dev");
  });

  it("is kept and printed for a step that fails", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team"],
      answer: (args) => (args[0] === "deploy" ? { code: 1, out: `${WRANGLER_SAID}\nthe upload failed` } : saying(args)),
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${WRANGLER_SAID}\nthe upload failed`);
  });

  it("is kept and printed when the dry run fails, and not shown when it works", async () => {
    const failed = await run({
      args: ["deploy", "--name", "my-team", "--dry-run"],
      answer: () => ({ code: 1, out: `${WRANGLER_SAID}\nthe build failed` }),
    });
    expect(failed.code).toBe(1);
    expect(failed.err).toContain(`${WRANGLER_SAID}\nthe build failed`);
    const built = await run({ args: ["deploy", "--name", "my-team", "--dry-run"], answer: saying });
    expect(built.code).toBe(0);
    expect(built.calls.map((call) => call.show)).toEqual([false]);
    expect([...built.out, ...built.err].join("\n")).not.toContain(WRANGLER_SAID);
  });

  it("is shown as it runs in a dry run with --show-wrangler, and not printed a second time when the build fails", async () => {
    const built = await run({ args: ["deploy", "--name", "my-team", "--dry-run", "--show-wrangler"], answer: saying });
    expect(built.code).toBe(0);
    expect(built.calls.map((call) => call.show)).toEqual([true]);
    const failed = await run({
      args: ["deploy", "--name", "my-team", "--dry-run", "--show-wrangler"],
      answer: () => ({ code: 1, out: `${WRANGLER_SAID}\nthe build failed` }),
    });
    expect(failed.code).toBe(1);
    expect(failed.err).toEqual(["Wrangler did not build the Worker:"]);
  });

  it("is shown as it runs with --show-wrangler, and then not printed a second time for a step that fails", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--show-wrangler"],
      answer: (args) => (args[0] === "deploy" ? { code: 1, out: `${WRANGLER_SAID}\nthe upload failed` } : saying(args)),
    });
    expect(result.code).toBe(1);
    expect(result.calls.map((call) => call.show)).toEqual([true, true]);
    expect(result.err.join("\n")).not.toContain(WRANGLER_SAID);
    expect(result.err[0]).toBe("Wrangler did not deploy the Worker:");
    const listing = await run({
      args: ["deploy", "--name", "my-team", "--show-wrangler"],
      answer: () => ({ code: 1, out: `${WRANGLER_SAID}\nno login` }),
    });
    expect(listing.code).toBe(1);
    expect(listing.err.join("\n")).not.toContain(WRANGLER_SAID);
  });
});

describe("Wrangler's warnings from a step that works", () => {
  // The pinned Wrangler's warning before it deploys over a Worker last changed through the API, as it printed it
  // against a local server on 26 Dec 2026, without its colours, with its second line in BELONGS.
  const WARNED = "▲ [WARNING] You are about to upload a Worker that was last updated via the script API.";
  const BELONGS = "  Edits that have been made via the script API will be overridden by your local code and config.";

  it("are printed on standard error, though the run does not show Wrangler, and the run still works", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--take-over"],
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? { code: 0, out: JSON.stringify([{ name: "DEPLOYMENT_SECRET" }, { name: "OWNER_TOKEN" }]) }
          : args[0] === "deploy"
            ? { code: 0, out: `${WARNED}\n${DEPLOYED.out}` }
            : SECRET_SET,
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.err[0]).toBe("Wrangler warned while deploying the Worker:");
    expect(result.err[1]).toContain(WARNED);
  });

  it("are not printed a second time when the run shows Wrangler, and nothing is printed for a step with none", async () => {
    const shown = await run({
      args: ["deploy", "--name", "my-team", "--show-wrangler"],
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? NO_WORKER
          : args[0] === "deploy"
            ? { code: 0, out: `${WARNED}\n${DEPLOYED.out}` }
            : SECRET_SET,
    });
    expect(shown.code, shown.err.join("\n")).toBe(0);
    expect(shown.err).toEqual([]);
    const quiet = await run({ args: ["deploy", "--name", "my-team"] });
    expect(quiet.err).toEqual([]);
  });

  it("from the list of secrets are printed too, and the list still read from standard output", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--take-over"],
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? {
              code: 0,
              out: `${WARNED}\n${JSON.stringify([{ name: "DEPLOYMENT_SECRET" }, { name: "OWNER_TOKEN" }])}`,
              stdout: JSON.stringify([{ name: "DEPLOYMENT_SECRET" }, { name: "OWNER_TOKEN" }]),
            }
          : args[0] === "deploy"
            ? DEPLOYED
            : SECRET_SET,
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.err).toEqual(["Wrangler warned while listing the Worker's secrets:", WARNED]);
    // Both secrets were listed, so neither is set again.
    expect(result.calls.filter((call) => call.args[1] === "put")).toEqual([]);
  });

  it("from a dry run's build are printed too", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--dry-run"],
      answer: () => ({ code: 0, out: `${WARNED}\nTotal Upload: 1 KiB` }),
    });
    expect(result.code).toBe(0);
    expect(result.err).toEqual(["Wrangler warned while building the Worker:", WARNED]);
  });

  /** A dry run whose build says `out`, and what the command printed on standard error. */
  async function built(out: string): Promise<readonly string[]> {
    const result = await run({ args: ["deploy", "--name", "my-team", "--dry-run"], answer: () => ({ code: 0, out }) });
    expect(result.code).toBe(0);
    return result.err;
  }

  it("are found in Wrangler's coloured output, and printed without the colour codes, with the lines that belong to them", async () => {
    // Wrangler colours a warning even into a pipe, with codes inside the brackets of [WARNING].
    const coloured =
      "\u001b[33m▲ \u001b[43;33m[\u001b[43;30mWARNING\u001b[43;33m]\u001b[0m \u001b[1mYou are about to upload a Worker that was last updated via the script API.\u001b[0m";
    expect(await built(`${coloured}\n\n${BELONGS}\n\n\nTotal Upload: 0.02 KiB / gzip: 0.04 KiB`)).toEqual([
      "Wrangler warned while building the Worker:",
      `${WARNED}\n\n${BELONGS}`,
    ]);
  });

  it("leave out Wrangler's warning that a proxy is set, which it gives at every start", async () => {
    const proxy = "▲ [WARNING] Proxy environment variables detected. We'll use your proxy for fetch requests.";
    expect(await built(`${proxy}\n\nTotal Upload: 1 KiB`)).toEqual([]);
    expect(await built(`${proxy}\n\n${WARNED}\nTotal Upload: 1 KiB`)).toEqual([
      "Wrangler warned while building the Worker:",
      WARNED,
    ]);
  });
});

describe("telling a person in a chat channel", () => {
  const ADDRESS = "https://chat.example.org/hooks/T0123456789/B0123456789/abcdefghijklmnopqrstuvwx";

  function webhookFile(at: { readonly home: string }, text: string): string {
    const path = join(dirname(at.home), "webhook");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  it("sets TELL_WEBHOOK_URL from the file, on standard input, after the owner token, and keeps neither the address nor the path", async () => {
    const at = folders();
    const path = webhookFile(at, `${ADDRESS}\n`);
    const result = await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", path], at });
    expect(result.code, result.err.join("\n")).toBe(0);
    const config = join(at.home, "my-team", "wrangler.json");
    expect(result.calls.map((call) => call.args.slice(0, 3).join(" "))).toEqual([
      "secret list --name",
      `deploy --config ${config}`,
      "secret put DEPLOYMENT_SECRET",
      "secret put OWNER_TOKEN",
      "secret put TELL_WEBHOOK_URL",
    ]);
    const put = result.calls[4];
    expect(put?.args).toEqual(["secret", "put", "TELL_WEBHOOK_URL", "--name", "my-team", "--config", config]);
    expect(put?.input).toBe(ADDRESS);
    const kept = readFileSync(join(at.home, "my-team", "deployment.json"), "utf8");
    expect(kept).not.toContain("webhook");
    expect(kept).not.toContain("chat.example.org");
    expect(result.out.at(-1)).toContain("TELL_WEBHOOK_URL is set");
  });

  it("prints no 16 characters of the address on either stream or in an argument, whether the run works or fails", async () => {
    const at = folders();
    const path = webhookFile(at, ADDRESS);
    const worked = await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", path], at });
    const failed = await run({
      args: ["deploy", "--name", "my-team", "--tell-webhook-file", path],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "put" && args[2] === "TELL_WEBHOOK_URL"
          ? { code: 1, out: "✘ [ERROR] the secret was not taken" }
          : args[0] === "secret" && args[1] === "list"
            ? { code: 0, out: JSON.stringify([{ name: "DEPLOYMENT_SECRET" }, { name: "OWNER_TOKEN" }]) }
            : DEPLOYED,
    });
    expect([worked.code, failed.code]).toEqual([0, 1]);
    const printed = [worked, failed]
      .flatMap((result) => [...result.out, ...result.err, ...result.calls.flatMap((call) => call.args)])
      .join("\n");
    // The search finds what is printed: the Worker's name, which is no secret.
    expect(printed).toContain("my-team");
    for (let start = 0; start + 16 <= ADDRESS.length; start += 1)
      expect(printed).not.toContain(ADDRESS.slice(start, start + 16));
    expect(failed.err.join("\n")).toContain("TELL_WEBHOOK_URL is not set.");
  });

  it("sets it again on a later run with another file, replacing the address", async () => {
    const at = folders();
    await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", webhookFile(at, ADDRESS)], at });
    const other = `${ADDRESS}-other`;
    const later = await run({
      args: ["deploy", "--name", "my-team", "--tell-webhook-file", webhookFile(at, other)],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? {
              code: 0,
              out: JSON.stringify([
                { name: "DEPLOYMENT_SECRET" },
                { name: "OWNER_TOKEN" },
                { name: "TELL_WEBHOOK_URL" },
              ]),
            }
          : args[0] === "deploy"
            ? DEPLOYED
            : SECRET_SET,
    });
    expect(later.code, later.err.join("\n")).toBe(0);
    expect(later.calls.filter((call) => call.args[1] === "put").map((call) => [call.args[2], call.input])).toEqual([
      ["TELL_WEBHOOK_URL", other],
    ]);
  });

  it("sets nothing without the option, and says in its last line which option would", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team"] });
    expect(result.calls.some((call) => call.args[2] === "TELL_WEBHOOK_URL")).toBe(false);
    expect(result.out.at(-1)).toBe(
      "A person can be told in a chat channel of mail that waits with no session asking for it, and of sends refused at a limit: run again with --tell-webhook-file <path>, a file holding the channel's webhook address.",
    );
  });

  it("says, without the option, that an address set before stays and how to replace it", async () => {
    const result = await run({
      args: ["deploy", "--name", "my-team", "--take-over"],
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? {
              code: 0,
              out: JSON.stringify([
                { name: "DEPLOYMENT_SECRET" },
                { name: "OWNER_TOKEN" },
                { name: "TELL_WEBHOOK_URL" },
              ]),
            }
          : DEPLOYED,
    });
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.calls.some((call) => call.args[2] === "TELL_WEBHOOK_URL")).toBe(false);
    expect(result.out.at(-1)).toContain("--tell-webhook-file <path> replaces it");
  });

  it.each([
    ["an http: address", "http://chat.example.org/hooks/abcdefghijklmnop"],
    ["an empty file", ""],
    ["text that is no URL", "abcdefghijklmnopqrstuvwxyz0123456789"],
    ["two lines", `${ADDRESS}\n${ADDRESS}`],
    ["an address with a space", "https://chat.example.org/hooks/abc defghijklmnop"],
  ])("refuses %s before calling Wrangler, saying nothing of what the file holds", async (_, text) => {
    const at = folders();
    const path = webhookFile(at, text);
    const result = await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", path], at });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toEqual([
      `The file given with --tell-webhook-file (starting ${path.slice(0, 8)}, ${path.length} characters) does not hold a webhook address: one line, an https: address and nothing else.`,
    ]);
    for (let start = 0; start + 16 <= text.length; start += 1)
      expect(result.err.join("\n")).not.toContain(text.slice(start, start + 16));
  });

  it("refuses a file that does not exist, or a folder, before calling Wrangler", async () => {
    const at = folders();
    const missing = join(dirname(at.home), "no-such-file");
    const folder = at.packageFolder;
    for (const [path, said] of [
      [missing, "does not exist"],
      [folder, "is not a file"],
    ] as const) {
      const result = await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", path], at });
      expect(result.code).toBe(1);
      expect(result.calls).toEqual([]);
      expect(result.err[0]).toBe(
        `The file given with --tell-webhook-file (starting ${path.slice(0, 8)}, ${path.length} characters) ${said}, so it holds no webhook address.`,
      );
    }
  });

  it("names a file whose start is not visible ASCII by its length alone", async () => {
    for (const given of [" /hooks/file", "é/hooks/file"]) {
      const result = await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", given] });
      expect(result.code).toBe(1);
      expect(result.err).toEqual([
        `The file given with --tell-webhook-file (${given.length} characters) does not exist, so it holds no webhook address.`,
      ]);
    }
  });

  it("names no 16 characters of what is given in the file's place, such as the address pasted there", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", ADDRESS] });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toEqual([
      `The file given with --tell-webhook-file (starting https://, ${ADDRESS.length} characters) does not exist, so it holds no webhook address.`,
    ]);
    const printed = [...result.out, ...result.err].join("\n");
    for (let start = 0; start + 16 <= ADDRESS.length; start += 1)
      expect(printed).not.toContain(ADDRESS.slice(start, start + 16));
  });

  it.skipIf(process.getuid?.() === 0)(
    "refuses a file this user may not read before calling Wrangler (skipped as root, who reads through a file's mode)",
    async () => {
      const at = folders();
      const path = webhookFile(at, ADDRESS);
      chmodSync(path, 0o000);
      const result = await run({ args: ["deploy", "--name", "my-team", "--tell-webhook-file", path], at });
      expect(result.code).toBe(1);
      expect(result.calls).toEqual([]);
      expect(result.err[0]).toBe(
        `The file given with --tell-webhook-file (starting ${path.slice(0, 8)}, ${path.length} characters) cannot be read by this user, so its address cannot be set.`,
      );
    },
  );

  it.each([
    ["the deploy", "deploy"],
    ["the secret's put", "secret"],
  ])("says, when %s fails, that an address set before is still in place, not that none is set", async (_, failing) => {
    const at = folders();
    const result = await run({
      args: ["deploy", "--name", "my-team", "--take-over", "--tell-webhook-file", webhookFile(at, ADDRESS)],
      at,
      answer: (args) =>
        args[0] === "secret" && args[1] === "list"
          ? {
              code: 0,
              out: JSON.stringify([
                { name: "DEPLOYMENT_SECRET" },
                { name: "OWNER_TOKEN" },
                { name: "TELL_WEBHOOK_URL" },
              ]),
            }
          : args[0] === failing
            ? { code: 1, out: "✘ [ERROR] it failed" }
            : args[0] === "deploy"
              ? DEPLOYED
              : SECRET_SET,
    });
    expect(result.code).toBe(1);
    const said = result.err.join("\n");
    expect(said).toContain(
      "TELL_WEBHOOK_URL is not replaced: the address set before is still in place, and the Worker still uses it.",
    );
    expect(said).not.toContain("TELL_WEBHOOK_URL is not set.");
  });

  it("is a usage error beside --dry-run, which sets no secret", async () => {
    const result = await run({ args: ["deploy", "--name", "my-team", "--dry-run", "--tell-webhook-file", "x"] });
    expect(result.code).toBe(2);
    expect(result.err[0]).toBe("--tell-webhook-file sets a secret; --dry-run sets none.");
  });
});
