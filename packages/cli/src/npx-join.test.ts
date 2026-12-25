import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXIT } from "./exit-code/exit-code.ts";
import type { Io } from "./io/io.ts";
import { thisMachine } from "./machine/machine.ts";
import { run } from "./run/run.ts";

// The prompt issue-code prints, run through the real npx as a session would
// paste it (#335). npm writes the command line it runs into its debug log,
// under the cache's `_logs`, as `verbose argv`, so an invite given to `npx`
// as an argument stays in a file. The prompt gives it on standard input, and
// this test searches every file under the home and the npm cache for any part
// of it. It fetches a published CLI from the npm registry with no credential,
// publishes nothing, and the invite is one to a test server on the loopback.

/** A published CLI that takes the invite on standard input with `join -`. */
const PUBLISHED = "0.10.0";
const OWNER_TOKEN = "owner-token-for-the-npx-join-test-4b8e1d27";
const spawned = promisify(execFile);

let root: string;

/** An environment of the test's own: the path, a home, an npm cache and config of its own, and the proxy where one is set. */
function environment(name: string): Readonly<Record<string, string>> {
  const at = join(root, name);
  mkdirSync(join(at, "home"), { recursive: true });
  mkdirSync(join(at, "cache"), { recursive: true });
  writeFileSync(join(at, "npmrc"), "");
  writeFileSync(join(at, "global-npmrc"), "");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: join(at, "home"),
    npm_config_cache: join(at, "cache"),
    // No credential reaches npm: its config files are the test's own, and empty.
    npm_config_userconfig: join(at, "npmrc"),
    npm_config_globalconfig: join(at, "global-npmrc"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  };
  // A proxy the tests run behind, and the certificates it signs with, so npx reaches the registry.
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && /^(https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(key)) {
      env[key] = value;
    }
  }
  // The server is on the loopback, which no proxy reaches.
  const noProxy = [env.NO_PROXY ?? env.no_proxy, "127.0.0.1", "localhost"].filter(Boolean).join(",");
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

/** Whether npm reaches the registry from here: the test cannot run where it does not. */
async function registryReached(): Promise<boolean> {
  root = mkdtempSync(join(tmpdir(), "politburo-npx-join-"));
  try {
    const { stdout } = await spawned("npm", ["view", `@politburo/cli@${PUBLISHED}`, "version"], {
      env: environment("probe"),
      cwd: root,
      timeout: 60_000,
    });
    if (stdout.trim() === PUBLISHED) return true;
  } catch {
    // Not reached: said below.
  }
  // No test runs, so nothing else removes the folder.
  rmSync(root, { recursive: true, force: true });
  return false;
}

const reached = await registryReached();

// CI reaches the registry, so a run there that does not has broken the probe or
// the network, and the one test of this promise must not turn itself off.
it.runIf(!reached && process.env.CI !== undefined && process.env.CI !== "")(
  "reaches the npm registry on CI, where the test of the prompt's command must run",
  () => {
    expect.fail(`npm view @politburo/cli@${PUBLISHED} did not answer the version on CI`);
  },
);

/** Every 16-character run of `secret`, so a part of it kept is found as well as the whole. */
function partsOf(secret: string): readonly string[] {
  const parts: string[] = [];
  for (let start = 0; start + 16 <= secret.length; start++) parts.push(secret.slice(start, start + 16));
  return parts;
}

/** Every file under `folder`, with what it holds. */
function filesUnder(folder: string): readonly { readonly path: string; readonly text: string }[] {
  const found: { readonly path: string; readonly text: string }[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found.push({ path, text: readFileSync(path).toString("latin1") });
  }
  return found;
}

/** The files under the home and the npm cache that hold any part of `secret`. */
function keeping(env: Readonly<Record<string, string>>, secret: string): readonly string[] {
  const parts = partsOf(secret);
  return [...filesUnder(env.HOME ?? ""), ...filesUnder(env.npm_config_cache ?? "")]
    .filter(({ text }) => parts.some((part) => text.includes(part)))
    .map(({ path }) => path);
}

/** Runs the CLI in-process as the owner, against the loopback server. */
async function asOwner(server: LoopbackServer, argv: readonly string[]): Promise<string> {
  let stdout = "";
  let stderr = "";
  let ids = 0;
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_TOPOLOGY: "build",
      POLITBURO_OWNER_TOKEN: OWNER_TOKEN,
      POLITBURO_HOME: join(root, "owner"),
    },
    stdinIsTerminal: true,
    stdin: () => Promise.reject(new Error("The owner's commands here read nothing on standard input")),
    stdout: (text) => {
      stdout += text;
    },
    stdoutIsTerminal: false,
    stderr: (text) => {
      stderr += text;
    },
    print: (text) => {
      stdout += text;
      return Promise.resolve("written");
    },
    home: join(root, "owner-home"),
    cwd: root,
    sleep: () => Promise.resolve(),
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("The owner's commands start no process");
    },
    newCommandId: () => `npx-join-${++ids}-${argv[0] ?? ""}`,
  };
  const exit = await run(io, "0.0.0-test");
  expect([exit, stderr]).toEqual([EXIT.ok, expect.any(String)]);
  return stdout;
}

// Skipped where npm cannot reach the registry, since the test runs a published CLI: it has nothing to run there.
// Skipped off CI where the registry is out of reach, as in a sandbox with no network.
describe.skipIf(!reached)("the prompt's join command, through the real npx", () => {
  let server: LoopbackServer;
  let prompt: string;

  beforeAll(async () => {
    server = await loopbackServer({});
    server.world("acme").host.identity.signIn(OWNER_TOKEN, "ada");
    const topology = join(root, "build.yaml");
    writeFileSync(topology, "topology: build\nteams:\n  payments:\n    lead: { role: lead }\n");
    const applied = await asOwner(server, ["apply", topology]);
    const lead = /^(\S+) payments\/lead$/m.exec(applied)?.[1] ?? "";
    prompt = await asOwner(server, ["issue-code", lead, "--cli-version", PUBLISHED]);
  });
  afterAll(async () => {
    await server.close();
  });

  /** The command the prompt prints, from `npx` to the heredoc's end, and the invite in it. */
  function printed(): { readonly command: string; readonly invite: string } {
    const lines = prompt.split("\n");
    const at = lines.findIndex((line) => line.startsWith("npx -y "));
    const invite = lines[at + 1] ?? "";
    expect(invite).toMatch(/^pb1\.[A-Za-z0-9_-]+\.\S+$/);
    return { command: lines.slice(at, at + 3).join("\n"), invite };
  }

  it("leaves no part of the invite in any file under the home or the npm cache, and joins", async () => {
    const { command, invite } = printed();
    const env = environment("pasted");

    const ran = await spawned("sh", ["-c", command], { env, cwd: root, timeout: 180_000 });

    expect(ran.stdout).toContain("Its role charter, as the control plane generated it:");
    // npm logged the command it ran, so the search covers what it keeps. Its words
    // around the arguments differ between npm's versions, so only they are matched.
    const logs = filesUnder(join(env.npm_config_cache ?? "", "_logs"));
    expect(logs.some(({ text }) => /verbose argv .*"join" "-"/.test(text))).toBe(true);
    expect(keeping(env, invite)).toEqual([]);
  }, 240_000);

  it("finds the invite npm kept for the old form, an argument, which shows the search can see it", async () => {
    const { invite } = printed();
    const env = environment("argument");

    // The invite's code was used by the join above, so this one is refused; npm has logged it by then.
    await spawned("sh", ["-c", `npx -y @politburo/cli@${PUBLISHED} join '${invite}'`], {
      env,
      cwd: root,
      timeout: 180_000,
    }).catch(() => undefined);

    const kept = keeping(env, invite);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((path) => path.startsWith(join(env.npm_config_cache ?? "", "_logs")))).toBe(true);
  }, 240_000);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
