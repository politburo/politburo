import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { positionId, Secret, topologyName } from "@politburo/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { workspaceId } from "../configuration/configuration.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { TOOL_USE_TIMEOUT } from "../init/init.ts";
import { NOTE_TOLD_TOOL_USE_LIMIT_MS } from "../state/kept-binding.ts";
import { LISTENER_ARMING_WAIT_MS } from "../state/kept-listener.ts";
import { STATE_FORMAT, sessionStateFrom, writeState } from "../state/state.ts";
import { HEARTBEAT_SKIP_TEST } from "./heartbeat-skip.ts";
import { HOOK_TELLS_AGENT } from "./hook.ts";
import { PROMPT_SUBMIT_SKIP_TEST_PER_HOME } from "./prompt-skip.ts";

// The repository's Claude Code settings, which run the session kit's hooks,
// and their command lines run as Claude Code runs them, through `sh -c`:
// with no server configured they exit 0 at once without starting Node, and
// with one they start the CLI from the checkout. The last test is the one
// real detached start: the hook returns while the heartbeat it started is
// still waiting for its answer, and the stop that answer carries reaches the
// next tool-use hook through what the heartbeat kept on disk.

const CHECKOUT = join(import.meta.dirname, "..", "..", "..", "..");
const SETTINGS = join(CHECKOUT, ".claude", "settings.json");

const hookCommand = z.strictObject({ type: z.literal("command"), command: z.string(), timeout: z.int().min(1) });
const settingsSchema = z.strictObject({
  hooks: z.strictObject({
    SessionStart: z.tuple([z.strictObject({ hooks: z.tuple([hookCommand]) })]),
    PostToolUse: z.tuple([z.strictObject({ matcher: z.literal("*"), hooks: z.tuple([hookCommand]) })]),
    UserPromptSubmit: z.tuple([z.strictObject({ hooks: z.tuple([hookCommand]) })]),
    Stop: z.tuple([z.strictObject({ hooks: z.tuple([hookCommand]) })]),
  }),
  permissions: z.strictObject({ allow: z.array(z.string()) }),
});

function settings() {
  return settingsSchema.parse(JSON.parse(readFileSync(SETTINGS, "utf8")));
}

let folder: string;
let closers: (() => Promise<void>)[];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "politburo-settings-"));
  closers = [];
});
afterEach(async () => {
  for (const close of closers) await close();
  rmSync(folder, { recursive: true, force: true });
});

type Exited = { readonly exit: number; readonly stdout: string; readonly stderr: string };

// Node writes its own warnings on some admitted versions; they are Node's, not the CLI's.
function withoutNodeWarnings(stderr: string): string {
  return stderr
    .split(/(?<=\n)/)
    .filter((line) => !/^\(node:\d+\) \w*Warning: /.test(line) && !line.startsWith("(Use `node --trace-warnings"))
    .join("");
}

/** Runs a hook's command line through `/bin/sh -c`, as Claude Code does, with exactly the environment given. */
function shell(command: string, env: Readonly<Record<string, string>>): Promise<Exited> {
  return new Promise((resolve) => {
    const child = execFile("/bin/sh", ["-c", command], { env, timeout: 30_000 }, (error, stdout, stderr) => {
      const exit = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
      resolve({ exit, stdout, stderr: withoutNodeWarnings(stderr) });
    });
    // Claude Code gives a hook its input as JSON on standard input. The CLI
    // reads it (--hook-input) only once it has found a session, so either the
    // guard or the CLI may end before anything reads it, and the write may meet
    // a closed pipe (EPIPE), which is no failure of the hook.
    child.stdin?.on("error", () => {});
    child.stdin?.end('{"hook_event_name":"PostToolUse"}');
  });
}

/** A folder for `PATH` that holds no `node`, so a command line that tried to start Node could not. */
function pathWithoutNode(): string {
  const empty = join(folder, "no-node");
  mkdirSync(empty, { recursive: true });
  return empty;
}

/** A folder for `PATH` that holds the system's `date` alone, the one tool the prompt line runs, and no `node`. */
function pathWithDateAlone(): string {
  const dateAlone = join(folder, "date-alone");
  mkdirSync(dateAlone, { recursive: true });
  const date = ["/usr/bin/date", "/bin/date"].find((path) => existsSync(path));
  if (date === undefined) throw new Error("No date on this machine");
  if (!existsSync(join(dateAlone, "date"))) symlinkSync(date, join(dateAlone, "date"));
  return dateAlone;
}

/** A folder for `PATH` whose `node` only says it was started, so a command line that starts Node prints. */
function pathWithFakeNode(): string {
  const fake = join(folder, "fake-node");
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, "node"), "#!/bin/sh\necho node started\nexit 1\n", { mode: 0o755 });
  return fake;
}

/** `PATH` with this Node's folder first, then the system's own. */
const PATH_WITH_NODE = `${dirname(process.execPath)}:/usr/bin:/bin`;

describe("the repository's Claude Code settings", () => {
  it("parse, and name the four events as Claude Code spells them, each with one command and a timeout", () => {
    const parsed = settings();
    expect(Object.keys(parsed.hooks)).toEqual(["SessionStart", "PostToolUse", "UserPromptSubmit", "Stop"]);
    expect(parsed.hooks.SessionStart[0].hooks[0].command).toContain(
      'node "$CLAUDE_PROJECT_DIR/packages/cli/src/main.ts" hook session-start',
    );
    expect(parsed.hooks.PostToolUse[0].hooks[0].command).toContain(
      'node "$CLAUDE_PROJECT_DIR/packages/cli/src/main.ts" hook tool-use',
    );
    expect(parsed.hooks.UserPromptSubmit[0].hooks[0].command).toContain(
      'node "$CLAUDE_PROJECT_DIR/packages/cli/src/main.ts" hook prompt-submit',
    );
    expect(parsed.hooks.Stop[0].hooks[0].command).toContain(
      'node "$CLAUDE_PROJECT_DIR/packages/cli/src/main.ts" hook stop',
    );
  });

  it("pass --hook-input from all four lines, so each hook reads the session id Claude Code gives", () => {
    const parsed = settings();
    // Without it a hook reads no input, so it has no session to bind or compare.
    expect(parsed.hooks.SessionStart[0].hooks[0].command).toMatch(/ hook session-start --hook-input$/);
    expect(parsed.hooks.PostToolUse[0].hooks[0].command).toMatch(/ hook tool-use --hook-input$/);
    expect(parsed.hooks.UserPromptSubmit[0].hooks[0].command).toMatch(/ hook prompt-submit --hook-input; exit 0$/);
    expect(parsed.hooks.Stop[0].hooks[0].command).toMatch(/ hook stop --hook-input; exit 0$/);
  });

  it("give the tool-use hook more time than its two waits together, which one run can meet", () => {
    // Binding's wait for the told list and the wait for a new listener, with Node's start and the hook's work on top.
    const waits = NOTE_TOLD_TOOL_USE_LIMIT_MS + LISTENER_ARMING_WAIT_MS;
    for (const seconds of [settings().hooks.PostToolUse[0].hooks[0].timeout, TOOL_USE_TIMEOUT]) {
      expect(waits).toBeLessThan(seconds * 1_000);
    }
  });

  it("give the stop hook more time than its wait for a listener just armed, with room for Node to start", () => {
    // Killed in its wait, the hook would never hold a turn, and nothing else would say so.
    expect(LISTENER_ARMING_WAIT_MS + 5_000).toBeLessThanOrEqual(settings().hooks.Stop[0].hooks[0].timeout * 1_000);
  });

  it("allow exactly the two tools a session uses to read and set its own title, and nothing more", () => {
    expect(settings().permissions.allow).toEqual([
      "mcp__claude-code-remote__set_session_title",
      "mcp__claude-code-remote__get_session",
    ]);
  });

  it("run nothing with no server configured: exit 0, no output, and no Node started, the variable unset or empty", async () => {
    const { SessionStart, PostToolUse, UserPromptSubmit, Stop } = settings().hooks;
    for (const command of [
      SessionStart[0].hooks[0].command,
      PostToolUse[0].hooks[0].command,
      UserPromptSubmit[0].hooks[0].command,
      Stop[0].hooks[0].command,
    ]) {
      for (const url of [{}, { POLITBURO_URL: "" }]) {
        // A `node` that says it was started, and a project folder with its dependencies: only the guard keeps it silent.
        const fake = await shell(command, { PATH: pathWithFakeNode(), CLAUDE_PROJECT_DIR: CHECKOUT, ...url });
        // No node on the PATH at all.
        const none = await shell(command, { PATH: pathWithoutNode(), CLAUDE_PROJECT_DIR: CHECKOUT, ...url });
        expect([fake, none]).toEqual([
          { exit: EXIT.ok, stdout: "", stderr: "" },
          { exit: EXIT.ok, stdout: "", stderr: "" },
        ]);
      }
    }
  });

  it("with a server configured but no Node or no dependencies, end with 0: session-start says what to do, tool-use says nothing", async () => {
    const { SessionStart, PostToolUse } = settings().hooks;
    const server = { POLITBURO_URL: "https://politburo.example.org", POLITBURO_WORKSPACE: "acme" };
    const noDependencies = join(folder, "fresh-checkout");
    mkdirSync(noDependencies);
    const cases = [
      { PATH: pathWithoutNode(), CLAUDE_PROJECT_DIR: CHECKOUT, ...server },
      { PATH: PATH_WITH_NODE, CLAUDE_PROJECT_DIR: noDependencies, HOME: folder, ...server },
    ];
    for (const env of cases) {
      const start = await shell(SessionStart[0].hooks[0].command, env);
      const tool = await shell(PostToolUse[0].hooks[0].command, env);
      expect(start).toEqual({
        exit: EXIT.ok,
        stdout:
          "politburo: the session kit cannot run yet: install the dependencies with pnpm install --frozen-lockfile, with Node on the PATH, then run node packages/cli/src/main.ts hook session-start.\n",
        stderr: "",
      });
      expect(tool).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
    }
  });

  describe("the prompt-submit line (#255)", () => {
    const server = { POLITBURO_URL: "https://politburo.example.org", POLITBURO_WORKSPACE: "acme" };
    const sessions = (): string => join(folder, ".politburo", "sessions");
    const listening = (): void => {
      mkdirSync(join(sessions(), "acme"), { recursive: true });
      writeFileSync(join(sessions(), "acme", "p-lead.listener.json"), "{}\n");
    };
    // A fake node that says it was started and ends with the exit given, and the system's own date.
    const fakeNodeExiting = (exit: number): string => {
      const fake = join(folder, `fake-node-${exit}`);
      mkdirSync(fake, { recursive: true });
      writeFileSync(join(fake, "node"), `#!/bin/sh\necho node started\nexit ${exit}\n`, { mode: 0o755 });
      return `${fake}:/usr/bin:/bin`;
    };
    const prompt = (): string => settings().hooks.UserPromptSubmit[0].hooks[0].command;
    const run = (exit: number): Promise<Exited> =>
      shell(prompt(), { PATH: fakeNodeExiting(exit), CLAUDE_PROJECT_DIR: CHECKOUT, HOME: folder, ...server });

    it("is the server's guard, the kit's shell test, then the CLI from the checkout, ending with 0 whatever it ends with", () => {
      expect(prompt()).toBe(
        `[ -n "$POLITBURO_URL" ] || exit 0; ${PROMPT_SUBMIT_SKIP_TEST_PER_HOME}; [ -d "$CLAUDE_PROJECT_DIR/node_modules" ] && command -v node >/dev/null 2>&1 || exit 0; node "$CLAUDE_PROJECT_DIR/packages/cli/src/main.ts" hook prompt-submit --hook-input; exit 0`,
      );
    });

    it("starts no Node while no listener has kept a promise, with a session kept or none", async () => {
      expect(await run(0)).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
      mkdirSync(join(sessions(), "acme"), { recursive: true });
      writeFileSync(join(sessions(), "acme", "p-lead.json"), "{}\n");
      expect(await run(0)).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
    });

    it("starts Node at most once a minute, and again once the minute is past", async () => {
      listening();
      expect(await run(0)).toEqual({ exit: EXIT.ok, stdout: "node started\n", stderr: "" });
      expect(await run(0)).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
      expect(await run(0)).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
      const now = Math.floor(Date.now() / 1000);
      writeFileSync(join(sessions(), "prompt-submit.window"), `${now - 120} ${now - 60}\n`);
      expect(await run(0)).toEqual({ exit: EXIT.ok, stdout: "node started\n", stderr: "" });
    });

    it("holds Node back from the window's first second up to the second before its end, and starts it at the end and after", async () => {
      listening();
      const at = async (second: number): Promise<Exited> => {
        // A `date` of the test's own, ahead of the system's on the PATH, gives each second asked for.
        const path = fakeNodeExiting(0);
        writeFileSync(join(path.split(":")[0] ?? "", "date"), `#!/bin/sh\necho ${second}\n`, { mode: 0o755 });
        writeFileSync(join(sessions(), "prompt-submit.window"), "1000 1060\n");
        return shell(prompt(), { PATH: path, CLAUDE_PROJECT_DIR: CHECKOUT, HOME: folder, ...server });
      };
      const started = { exit: EXIT.ok, stdout: "node started\n", stderr: "" };
      const held = { exit: EXIT.ok, stdout: "", stderr: "" };

      expect(await at(999)).toEqual(started);
      expect(await at(1000)).toEqual(held);
      expect(await at(1059)).toEqual(held);
      expect(await at(1060)).toEqual(started);
      expect(await at(1061)).toEqual(started);
    });

    it("starts no Node with no server configured, even in a home whose listener's promise the hook would tell", async () => {
      listening();
      // The server's variable unset, then empty.
      for (const configured of [{ POLITBURO_WORKSPACE: "acme" }, { ...server, POLITBURO_URL: "" }]) {
        rmSync(join(sessions(), "prompt-submit.window"), { force: true });
        const env = { PATH: fakeNodeExiting(0), CLAUDE_PROJECT_DIR: CHECKOUT, HOME: folder, ...configured };
        expect(await shell(prompt(), env)).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
      }
      // The same home with a server configured starts it: only the guard keeps the runs above silent.
      rmSync(join(sessions(), "prompt-submit.window"), { force: true });
      expect(await run(0)).toEqual({ exit: EXIT.ok, stdout: "node started\n", stderr: "" });
    });

    it("with no Node or no dependencies, ends with 0 and prints nothing, once past the shell test (#263)", async () => {
      listening();
      const noDependencies = join(folder, "fresh-checkout");
      mkdirSync(noDependencies);
      const cases = [
        // The one tool the line runs and no `node`, even where the system keeps one: a line that tried to start it would
        // print the shell's word.
        { PATH: pathWithDateAlone(), CLAUDE_PROJECT_DIR: CHECKOUT },
        // A `node` that says it was started, and a checkout with no dependencies.
        { PATH: fakeNodeExiting(0), CLAUDE_PROJECT_DIR: noDependencies },
      ];
      for (const env of cases) {
        rmSync(join(sessions(), "prompt-submit.window"), { force: true });
        expect(await shell(prompt(), { ...env, HOME: folder, ...server })).toEqual({
          exit: EXIT.ok,
          stdout: "",
          stderr: "",
        });
        // The shell test kept its window, so the line went on past it and only the check for Node ended it.
        expect(existsSync(join(sessions(), "prompt-submit.window"))).toBe(true);
      }
    });

    it("never ends with 2, which would refuse the person's prompt, whatever Node ends with", async () => {
      listening();
      for (const exit of [0, 1, 2, 3, 127]) {
        rmSync(join(sessions(), "prompt-submit.window"), { force: true });
        expect(await run(exit)).toEqual({ exit: EXIT.ok, stdout: "node started\n", stderr: "" });
      }
    });
  });

  describe("the stop line (#538)", () => {
    const server = { POLITBURO_URL: "https://politburo.example.org", POLITBURO_WORKSPACE: "acme" };
    const stop = (): string => settings().hooks.Stop[0].hooks[0].command;
    /** A `PATH` whose `node` prints a block decision and ends with `exit`, as a hook that held the turn would. */
    const fakeNodeHolding = (exit: number): string => {
      const fake = join(folder, `fake-node-${exit}`);
      mkdirSync(fake, { recursive: true });
      writeFileSync(join(fake, "node"), `#!/bin/sh\necho '{"decision":"block"}'\nexit ${exit}\n`, { mode: 0o755 });
      return `${fake}:/usr/bin:/bin`;
    };

    it("starts no Node in a home with no sessions folder, so a person who never joined pays nothing", async () => {
      expect(
        await shell(stop(), { PATH: fakeNodeHolding(0), CLAUDE_PROJECT_DIR: CHECKOUT, HOME: folder, ...server }),
      ).toEqual({
        exit: EXIT.ok,
        stdout: "",
        stderr: "",
      });
    });

    it("looks for the sessions folder under POLITBURO_HOME when it is set, and under the home folder only when it is not", async () => {
      const elsewhere = join(folder, "elsewhere");
      const held = { exit: EXIT.ok, stdout: '{"decision":"block"}\n', stderr: "" };
      const silent = { exit: EXIT.ok, stdout: "", stderr: "" };
      const run = (env: Readonly<Record<string, string>>): Promise<unknown> =>
        shell(stop(), { PATH: fakeNodeHolding(0), CLAUDE_PROJECT_DIR: CHECKOUT, HOME: folder, ...server, ...env });

      mkdirSync(join(elsewhere, "sessions"), { recursive: true });
      const underSetHome = await run({ POLITBURO_HOME: elsewhere });
      const underHomeFolder = await run({});
      mkdirSync(join(folder, ".politburo", "sessions"), { recursive: true });
      const setHomeWithout = await run({ POLITBURO_HOME: join(folder, "none") });

      expect([underSetHome, underHomeFolder, setHomeWithout]).toEqual([held, silent, silent]);
    });

    it("with no Node or no dependencies, ends with 0 and prints nothing, so the turn ends", async () => {
      mkdirSync(join(folder, ".politburo", "sessions"), { recursive: true });
      const noDependencies = join(folder, "fresh-checkout");
      mkdirSync(noDependencies);
      for (const env of [
        { PATH: pathWithoutNode(), CLAUDE_PROJECT_DIR: CHECKOUT },
        { PATH: fakeNodeHolding(0), CLAUDE_PROJECT_DIR: noDependencies },
      ]) {
        expect(await shell(stop(), { ...env, HOME: folder, ...server })).toEqual({
          exit: EXIT.ok,
          stdout: "",
          stderr: "",
        });
      }
    });

    it("passes on what the CLI prints and ends with 0 whatever it ends with, since exit 2 would hold the turn without a word", async () => {
      mkdirSync(join(folder, ".politburo", "sessions"), { recursive: true });
      for (const exit of [0, 1, 2, 3, 127]) {
        expect(
          await shell(stop(), { PATH: fakeNodeHolding(exit), CLAUDE_PROJECT_DIR: CHECKOUT, HOME: folder, ...server }),
        ).toEqual({
          exit: EXIT.ok,
          stdout: '{"decision":"block"}\n',
          stderr: "",
        });
      }
    });
  });

  it("tool-use starts no Node inside the heartbeat's window with no stop kept, and does without the window or with a stop", async () => {
    const command = settings().hooks.PostToolUse[0].hooks[0].command;
    expect(command).toContain(`|| exit 0; ${HEARTBEAT_SKIP_TEST}; [ -d`);
    const home = join(folder, "state");
    const workspace = join(home, "sessions", "acme");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "p-lead.json"), "{}\n");
    const seconds = Math.floor(Date.now() / 1000);
    utimesSync(join(workspace, "p-lead.json"), seconds - 10, seconds - 10);
    const env = {
      PATH: `${pathWithFakeNode()}:/usr/bin:/bin`,
      HOME: folder,
      CLAUDE_PROJECT_DIR: CHECKOUT,
      POLITBURO_URL: "https://politburo.example.org",
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: home,
    };
    const started = { exit: 1, stdout: "node started\n", stderr: "" };

    const noWindow = await shell(command, env);
    writeFileSync(join(workspace, "p-lead.heartbeat.window"), `${seconds - 1} ${seconds + 60}\n`);
    const inside = await shell(command, env);
    // A claim kept by join or enrol waits for the tool call whose output holds it, so the line must start the CLI.
    writeFileSync(join(workspace, "p-lead.binding-claim.json"), "{}\n");
    const claimed = await shell(command, env);
    rmSync(join(workspace, "p-lead.binding-claim.json"));
    // A marker of a binding over a told session: that session's calls must reach the CLI that tells it to stop.
    writeFileSync(join(workspace, "p-lead.binding-moved.json"), "{}\n");
    const moved = await shell(command, env);
    rmSync(join(workspace, "p-lead.binding-moved.json"));
    writeFileSync(join(workspace, "p-lead.stop.json"), "{}\n");
    const stopped = await shell(command, env);

    expect([noWindow, inside, claimed, moved, stopped]).toEqual([
      started,
      { exit: EXIT.ok, stdout: "", stderr: "" },
      started,
      started,
      started,
    ]);
  });

  it("start the CLI from the checkout with a server configured: session-start says how to report in", async () => {
    const ran = await shell(settings().hooks.SessionStart[0].hooks[0].command, {
      PATH: PATH_WITH_NODE,
      HOME: folder,
      CLAUDE_PROJECT_DIR: CHECKOUT,
      POLITBURO_URL: "https://politburo.example.org",
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: join(folder, "state"),
    });

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(
      "Politburo: no session is kept here for workspace acme at https://politburo.example.org.",
    );
    expect(ran.stdout).toContain(
      `POLITBURO_ENROLMENT_CODE=<the code> node ${join(CHECKOUT, "packages/cli/src/main.ts")} enrol`,
    );
  }, 30_000);

  it("start the heartbeat detached: the hook returns before it is answered, and the next one tells the stop it learned", async () => {
    // A server that holds each heartbeat until the test answers it.
    const held: ServerResponse[] = [];
    const heard: IncomingMessage[] = [];
    const server: Server = createServer((request, response) => {
      heard.push(request);
      request.resume();
      held.push(response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    const url = `http://127.0.0.1:${address.port}`;
    const home = join(folder, "state");
    const position = "p-lead";
    await keepSession({ home, server: url, position });
    const env = {
      PATH: PATH_WITH_NODE,
      HOME: folder,
      CLAUDE_PROJECT_DIR: CHECKOUT,
      POLITBURO_URL: url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: home,
    };
    const command = settings().hooks.PostToolUse[0].hooks[0].command;

    const first = await shell(command, env);

    // The hook has ended though the heartbeat it started cannot have been
    // answered: the test answers it only below. A hook that waited for its
    // heartbeat would never end, and the test would time out.
    expect(first).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
    await until(() => held.length === 1);
    // The CLI kept the window its shell test reads: a tool call inside it starts no Node at all. The window opens
    // at the first whole second after the heartbeat started, so the test waits for that second.
    const window = readFileSync(join(home, "sessions", "acme", `${position}.heartbeat.window`), "utf8");
    const opens = Number(window.split(" ")[0]);
    await until(() => Date.now() >= opens * 1000);
    const skipped = await shell(command, { ...env, PATH: `${pathWithFakeNode()}:/usr/bin:/bin` });
    expect(skipped).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
    expect(held[0]?.writableEnded).toBe(false);
    expect(heard[0]?.url).toBe("/w/acme/v1/heartbeat");
    expect(heard[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    // The server says a later session holds the position; the heartbeat keeps the stop for the next hook.
    held[0]?.writeHead(401, { "content-type": "application/json" });
    held[0]?.end('{"error":{"code":"session_replaced","stop":true}}');
    await until(() => existsSync(join(home, "sessions", "acme", `${position}.stop.json`)));

    const told = await shell(command, env);

    expect(told).toEqual({
      exit: HOOK_TELLS_AGENT,
      stdout: "",
      stderr: `politburo: this session was replaced (session_replaced): a later session holds position payments/lead (id ${position}). Stop working as position payments/lead (id ${position}): send and ack nothing more as it, and do not arm its listener.\n`,
    });
    expect(held).toHaveLength(1);
  }, 60_000);
});

const TOKEN = "p-lead.1.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/** Keeps a session's state as enrol would, for a server the test runs itself. */
async function keepSession(given: { readonly home: string; readonly server: string; readonly position: string }) {
  const id = <T>(made: { readonly ok: true; readonly value: T } | { readonly ok: false }): T => {
    if (!made.ok) throw new Error("Not an id");
    return made.value;
  };
  const state = sessionStateFrom({
    format: STATE_FORMAT,
    server: given.server,
    workspace: id(workspaceId("acme")),
    topology: id(topologyName("build")),
    position: id(positionId(given.position)),
    key: "payments/lead",
    team: "payments",
    role: "lead",
    generation: 1,
    sessionToken: new Secret(TOKEN),
    mailboxToken: { text: new Secret(`${given.position}.1.9999.${"0".repeat(64)}`), validUntil: 9_999 },
    cursor: 0,
  });
  if (!state.ok) throw new Error("Not state");
  await writeState(given.home, state.value);
}

/** Waits, in real time, until `done` holds, for at most 20 seconds: a process started apart from the test is not awaited. */
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; !done(); waited += 50) {
    if (waited > 20_000) throw new Error("Waited 20 seconds");
    await setTimeout(50);
  }
}
