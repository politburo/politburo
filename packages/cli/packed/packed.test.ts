import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterAll, beforeAll, expect, it } from "vitest";

// Run separately from the source tests. The only CLI this suite starts is
// npm's link into the installed tarball. The working folder has no local
// install of its own, which would take precedence over PATH.
const tarball = process.env.CLI_TARBALL;
if (!tarball || !isAbsolute(tarball)) throw new Error("Set CLI_TARBALL to the absolute path of the packed CLI");
const version = /^politburo-cli-(.+)\.tgz$/.exec(basename(tarball))?.[1];
if (!version) throw new Error("Expected the filename npm pack gave the CLI");
const npx = `npx -y @politburo/cli@${version}`;
const execute = promisify(execFile);
const token = randomUUID();
const held = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
let server: LoopbackServer;
let root: string;
let bin: string;
let node: string;

function folder(name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "packed-cli-"));
  const install = folder("install");
  await execute("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
    cwd: install,
    timeout: 120_000,
    env: {
      HOME: folder("npm"),
      PATH: process.env.PATH,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
      npm_config_update_notifier: "false",
      npm_config_userconfig: join(root, "user.npmrc"),
      npm_config_globalconfig: join(root, "global.npmrc"),
    },
  });
  bin = join(install, "node_modules", ".bin");
  node = folder("node-bin");
  symlinkSync(process.execPath, join(node, "node"));
  server = await loopbackServer({ now: Date.now, hold: { held: () => held.resolve(), limit: () => release.promise } });
  const world = server.world("local");
  world.host.identity.signIn(token, "owner");
  const applied = await world.post(
    "apply_topology",
    {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: { topology: "build", teams: { team: { worker: { role: "worker" } } } },
    },
    { person: token },
  );
  expect(applied.status).toBe(200);
}, 150_000);

afterAll(async () => {
  release.resolve();
  await server?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

// Keep the joining and direction marks and emoji selectors used in ordinary text.
const hidden = /[^\P{Cc}\n]|[\u2028\u2029]|(?![\u061c\u200c-\u200f]|\ufe0e|\ufe0f)\p{Default_Ignorable_Code_Point}/u;

function failureDetail(err: string): string {
  const detail = err.replaceAll(token, "[redacted]").replace(/pb1\.\S*/gu, "[redacted]");
  return detail.replace(new RegExp(hidden, "gu"), (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`);
}

it("keeps the error around a tab and a direction override without printing credentials", () => {
  const detail = failureDetail(`failed\tat\u202e line 3\n${token} pb1.synthetic`);
  expect(detail === "failed\\u{9}at\\u{202e} line 3\n[redacted] [redacted]").toBe(true);
});

type Options = {
  readonly home: string;
  readonly argv: readonly string[];
  readonly signal?: AbortSignal;
  readonly owner?: true;
  readonly path?: string;
  readonly input?: string;
  readonly refused?: true;
};
function cli(options: Options): Promise<string> {
  const { home, argv } = options;
  const env = {
    HOME: folder(home),
    PATH: options.path ?? `${bin}:${node}`,
    ...(options.owner
      ? {
          POLITBURO_OWNER_TOKEN: token,
          POLITBURO_URL: server.url,
          POLITBURO_WORKSPACE: "local",
          POLITBURO_TOPOLOGY: "build",
        }
      : {}),
  };
  return new Promise((resolve, reject) => {
    const child = execFile(
      join(bin, "politburo"),
      argv,
      { env, cwd: folder(`project-${home}`), timeout: 30_000 },
      (error, out, err) => {
        if ((error === null ? 0 : error.code) !== (options.refused ? 1 : 0)) {
          reject(new Error(`${argv[0]} exited ${error?.code ?? error?.signal ?? 0}\n${failureDetail(err)}`));
        } else if (options.refused && out !== "") {
          reject(new Error("Refusal also wrote to standard output"));
        } else if (hidden.test(err)) {
          reject(new Error("Hidden character on standard error"));
        } else resolve(options.refused ? err : out);
      },
    );
    options.signal?.addEventListener("abort", () => child.kill(), { once: true });
    child.stdin?.on("error", reject);
    child.stdin?.end(options.input);
  });
}

async function invite(): Promise<string> {
  const prompt = await cli({ home: "owner", argv: ["issue-code", "team/worker"], owner: true });
  // Never include a prompt or invite in a failed assertion.
  expect(prompt.includes(`${npx} join - <<`)).toBe(true);
  const line = prompt.split("\n").find((line) => line.startsWith("pb1."));
  if (!line) throw new Error("No position invite in prompt");
  return `${line}\n`;
}

it.each(["current", "absent", "older", "unrelated"])(
  "prints commands for a shell with %s CLI",
  async (name) => {
    const first = folder(`bin-${name}`);
    if (name === "older" || name === "unrelated") {
      writeFileSync(join(first, "politburo"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
      if (name === "older")
        writeFileSync(
          join(first, "package.json"),
          JSON.stringify({ name: "@politburo/cli", version: "0.0.1", bin: { politburo: "politburo" } }),
        );
    }
    const path = name === "absent" ? node : `${first}:${bin}:${node}`;
    const expected = name === "current" ? "politburo" : npx;
    const joined = await cli({ home: name, argv: ["join", "-"], input: await invite(), path });
    const again = await cli({ home: name, argv: ["join", "--again"], path });
    const status = await cli({ home: name, argv: ["status"], path });
    const started = await cli({ home: name, argv: ["hook", "session-start"], path });
    for (const output of [joined, again, status]) expect(output).toContain(`\`${expected} join --again --position `);
    for (const output of [joined, again, status, started]) {
      if (name === "current") expect(output).not.toContain("npx ");
      else expect(output).not.toContain("`politburo ");
    }
    for (const output of [joined, again, started]) expect(output).toContain(`\`${expected} listen --position `);
    expect(status).not.toMatch(/enrolled/iu);
    expect(again).toContain("Role charter: worker in team");
    const generation = /generation (\d+)/.exec(joined)?.[1];
    expect(generation).toBeDefined();
    expect(again).toContain(`generation ${generation}.`);
    expect(status).toContain(`generation ${generation},`);
  },
  60_000,
);

it("allows exactly session commands only with explicit consent", async () => {
  async function settings(home: string, args: readonly string[]): Promise<unknown> {
    await cli({ home, argv: ["init", "--here", "--write", ...args] });
    return JSON.parse(readFileSync(join(root, `project-${home}`, ".claude", "settings.json"), "utf8"));
  }
  expect(await settings("default", [])).not.toHaveProperty("permissions.allow");
  const commands =
    "join enrol send inbox read fetch-return sent ack listen heartbeat charter fetch-charter status positions hand-over".split(
      " ",
    );
  expect(await settings("bare", ["--allow-bare"])).toHaveProperty(
    "permissions.allow",
    commands.map((c) => `Bash(politburo ${c} *)`),
  );
}, 30_000);

it("explains an empty waiting list", async () => {
  const list = await cli({ home: "owner", argv: ["positions", "--as-person", "--waiting"], owner: true });
  expect(list).toContain("No position has mail waiting with nobody listening.");
  expect(list).toContain(
    "A position is listed once its mail has waited about 16 minutes and no listener has asked for about 20.",
  );
}, 30_000);

it("leaves a listening session in place and shows message text safely", async () => {
  const home = "mail";
  await cli({ home, argv: ["join", "-"], input: await invite() });
  // Wait for the server to hold the actual process before trying to resume.
  const listener = new AbortController();
  const notice = cli({ home, argv: ["listen", "--once"], signal: listener.signal });
  let heard: string;
  const text = "שלום 👩‍💻 ✈️";
  const body = `${text}\u001b\u007f\u009b\u202e\u200b`;
  try {
    await Promise.race([
      held.promise,
      notice.then(() => {
        throw new Error("Listener ended before the send");
      }),
    ]);
    const refusal = await cli({ home, argv: ["join", "--again"], refused: true });
    expect(refusal).toContain("--take-from-session-at-work");
    expect(refusal).not.toContain("listen");
    await cli({ home: "owner", argv: ["send", "--as-person", "--to", "team/worker", "--body", body], owner: true });
    release.resolve();
    heard = await notice;
  } finally {
    release.resolve();
    listener.abort();
    await notice.catch(() => undefined);
  }
  const inbox = await cli({ home, argv: ["inbox", "--all"] });
  expect(heard).toMatch(/^[\w-]+ [\w-]+ \d+\n$/u);
  const delivery = heard.split(" ")[0];
  if (!delivery) throw new Error("No delivery");
  const read = await cli({ home, argv: ["read", delivery] });
  const json = await cli({ home, argv: ["read", delivery, "--json"] });
  for (const output of [heard, inbox, read, json]) expect(output).not.toMatch(hidden);
  expect(inbox).toContain(delivery);
  expect(read).toContain(`${text}\\x1b\\x7f\\u009b\\u202e\\u200b`);
  expect(JSON.parse(json)).toHaveProperty("body", body);

  const limited = await cli({
    home: "owner",
    owner: true,
    argv: ["send", "--as-person", "--to", "team/worker", "--collect-within", "15m", "--body", "Review.", "--json"],
  });
  const answer = JSON.parse(limited);
  const by = new Date(answer.collectBy).toISOString();
  const view = () => cli({ home: "owner", owner: true, argv: ["sent", "--as-person", "--message", answer.message] });
  expect(await view()).toContain(`receipt due by ${by}`);
  expect(await cli({ home, argv: ["read", answer.deliveries[0], "--ack"] })).toContain(`Ack receipt by ${by}`);
  expect(await view()).toContain("receipt acked");
}, 60_000);
