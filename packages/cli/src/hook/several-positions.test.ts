import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer, Secret, topologyName } from "@politburo/core";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceId } from "../configuration/configuration.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { inviteText } from "../invite/invite.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";

// Two positions joined into one home, each by its own session's tool call, as
// #163's reported case had it (issue #199). Nothing of Politburo is in the
// environment but the state folder, as for sessions that joined from a paste,
// and every hook is given its session's input as the kit's lines give it.

const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const CLI = "npx -y @politburo/cli@1.2.3";

let server: LoopbackServer;
let root: string;
let now: number;

beforeEach(async () => {
  now = Date.UTC(2026, 11, 22, 9, 0, 0);
  server = await loopbackServer({ now: () => now });
  root = mkdtempSync(join(tmpdir(), "politburo-several-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

let commands = 0;
const commandId = (prefix: string): string => {
  commands += 1;
  return `${prefix}-${commands}`;
};

/** The key each position the tests apply was given, so a line that names a position key first can be built (#374). */
const keyOfPosition = new Map<string, string>();
/** A position as a line names it in prose, key first (#374). */
const nameOf = (position: string): string => `${keyOfPosition.get(position) ?? "no key known"} (id ${position})`;

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function workspaceWithTopology() {
  const world = server.world("acme");
  world.host.identity.signIn(ADA.person, "ada");
  const applied = await world.post(
    "apply_topology",
    { commandId: commandId("apply"), topology: "build", baseVersion: 0, document: TEAM },
    { ...ADA, now },
  );
  const positions = appliedTopologyAnswer.parse(resultOf(applied)).positions;
  const positionOf = (key: string): string => {
    const found = positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    keyOfPosition.set(found.id, key);
    return found.id;
  };
  const invite = async (key: string): Promise<string> => {
    const answer = await world.post(
      "issue_enrolment_code",
      { commandId: commandId("issue"), topology: "build", position: positionOf(key) },
      { ...ADA, now },
    );
    const code = issuedEnrolmentCodeAnswer.parse(resultOf(answer)).code;
    const workspace = workspaceId("acme");
    const topology = topologyName("build");
    if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
    return inviteText({
      server: { base: server.url, workspace: workspace.value },
      topology: topology.value,
      code: new Secret(code),
    }).reveal();
  };
  return { positionOf, invite };
}

type Ran = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly started: readonly (readonly string[])[];
};

/** Runs the CLI in-process in `home`, with the harness's input on standard input when one is given. */
async function cli(home: string, argv: readonly string[], ...input: readonly [unknown?]): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const started: (readonly string[])[] = [];
  const io: Io = {
    argv,
    env: { POLITBURO_HOME: home },
    stdinIsTerminal: false,
    stdin: () =>
      input.length === 0
        ? Promise.reject(new Error("Read only by a hook given --hook-input"))
        : Promise.resolve(new TextEncoder().encode(JSON.stringify(input[0]))),
    stdout: (text) => {
      stdout += text;
    },
    print: (text) => {
      io.stdout(text);
      return Promise.resolve("written");
    },
    stdoutIsTerminal: false,
    stderr: (text) => {
      stderr += text;
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => now,
    interrupt: new AbortController().signal,
    cli: CLI,
    machine: thisMachine(),
    startDetached: (startArgv) => {
      started.push(startArgv);
      return "started";
    },
    newCommandId: () => commandId("cli"),
  };
  const exit = await run(io, "1.2.3");
  return { exit, stdout, stderr, started };
}

/** One harness session in a home: its own join, its hooks as the kit runs them, and the heartbeat a hook starts. */
function session(home: string, id: string) {
  const start = (source: string): Promise<Ran> =>
    cli(home, ["hook", "session-start", "--hook-input"], {
      session_id: id,
      hook_event_name: "SessionStart",
      source,
    });
  const toolUse = (stdout: string): Promise<Ran> =>
    cli(home, ["hook", "tool-use", "--hook-input"], {
      session_id: id,
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "work" },
      tool_response: { stdout, stderr: "", interrupted: false },
    });
  return {
    start,
    toolUse,
    /** The agent's own Bash call of join, followed by the tool-use hook given what it printed. */
    join: async (invite: string): Promise<{ readonly joined: Ran; readonly hook: Ran }> => {
      const joined = await cli(home, ["join", invite]);
      return { joined, hook: await toolUse(joined.stdout) };
    },
    /** Runs a heartbeat the hook started, as its detached process would. */
    heartbeat: (started: readonly string[]): Promise<Ran> => cli(home, started),
  };
}

const charterOf = (role: string): string => `Role charter: ${role} in payments`;
const SEVERAL = "Several positions are kept in this home";
const minute = 60_000;

describe("a home that holds two positions, each joined by its own session", () => {
  it("gives each session its own charter, heartbeat and stop, through a resume, and a third session acts as neither", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const worker = positionOf("payments/worker");
    const home = join(root, "shared");
    const first = session(home, "session-first");
    const second = session(home, "session-second");
    const third = session(home, "session-third");

    // Each joins as its own position, by its own tool call, which binds it.
    const leadJoin = await first.join(await invite("payments/lead"));
    expect([leadJoin.joined.exit, leadJoin.joined.stderr]).toEqual([EXIT.ok, ""]);
    expect(leadJoin.hook.exit).toBe(EXIT.ok);
    now += 1_000;
    const workerJoin = await second.join(await invite("payments/worker"));
    expect(workerJoin.joined.exit).toBe(EXIT.ok);
    expect(workerJoin.hook.exit).toBe(EXIT.ok);
    expect(workerJoin.hook.stdout).not.toContain(SEVERAL);

    // Through a resume, each is told its own position's charter, and not the other's.
    for (const [each, own, other] of [
      [first, "lead", "worker"],
      [second, "worker", "lead"],
    ] as const) {
      const resumed = await each.start("resume");
      expect(resumed.exit).toBe(EXIT.ok);
      expect(resumed.stdout).not.toContain(SEVERAL);
      expect(resumed.stdout).toContain(charterOf(own));
      expect(resumed.stdout).not.toContain(charterOf(other));
    }

    // Each one's tool call starts the heartbeat of its own position, which the server hears.
    now += minute;
    const leadCall = await first.toolUse("ok");
    const workerCall = await second.toolUse("ok");
    expect(leadCall.started).toEqual([["heartbeat", "--position", lead]]);
    expect(workerCall.started).toEqual([["heartbeat", "--position", worker]]);
    const [leadStart] = leadCall.started;
    const [workerStart] = workerCall.started;
    if (leadStart === undefined || workerStart === undefined) throw new Error("Each started one");
    expect((await first.heartbeat(leadStart)).exit).toBe(EXIT.ok);
    expect((await second.heartbeat(workerStart)).exit).toBe(EXIT.ok);

    // A third session in the home is neither: told so at its start, it starts nothing at its calls.
    const thirdStart = await third.start("startup");
    expect(thirdStart.exit).toBe(EXIT.ok);
    expect(thirdStart.stdout).not.toContain(charterOf("lead"));
    expect(thirdStart.stdout).not.toContain(charterOf("worker"));
    expect(thirdStart.stdout).toContain("must not act as");
    const thirdCall = await third.toolUse("ok");
    expect(thirdCall.started).toEqual([]);

    // Another home takes the lead position: the lead's heartbeat learns it, and only the lead is told to stop.
    now += minute;
    const elsewhere = session(join(root, "elsewhere"), "session-elsewhere");
    expect((await elsewhere.join(await invite("payments/lead"))).joined.exit).toBe(EXIT.ok);
    now += minute;
    const leadAgain = await first.toolUse("ok");
    const [leadBeat] = leadAgain.started;
    if (leadBeat === undefined) throw new Error("A heartbeat is due");
    expect((await first.heartbeat(leadBeat)).exit).toBe(EXIT.stop);
    const leadStopped = await first.toolUse("ok");
    expect([leadStopped.exit, leadStopped.started]).toEqual([EXIT.usage, []]);
    expect(leadStopped.stderr).toContain(`a later session holds position ${nameOf(lead)}.`);
    const leadResumed = await first.start("resume");
    expect(leadResumed.stdout).toContain(`Stop working as position ${nameOf(lead)}:`);
    expect(leadResumed.stdout).not.toContain(charterOf("worker"));

    // The worker carries on as itself.
    const workerAgain = await second.toolUse("ok");
    expect(workerAgain.exit).toBe(EXIT.ok);
    expect(workerAgain.stderr).toBe("");
    const workerResumed = await second.start("resume");
    expect(workerResumed.stdout).toContain(charterOf("worker"));
    expect(workerResumed.stdout).not.toContain("Stop working as");
  }, 30_000);

  it("tells a session to stop when another session in the home joins as its position, and the others carry on", async () => {
    const { positionOf, invite } = await workspaceWithTopology();
    const worker = positionOf("payments/worker");
    const home = join(root, "shared");
    const first = session(home, "session-first");
    const second = session(home, "session-second");
    const fourth = session(home, "session-fourth");
    expect((await first.join(await invite("payments/lead"))).hook.exit).toBe(EXIT.ok);
    now += 1_000;
    expect((await second.join(await invite("payments/worker"))).hook.exit).toBe(EXIT.ok);
    // Told the worker's charter at its start, so it is kept as told the position.
    expect((await second.start("resume")).stdout).toContain(charterOf("worker"));

    // Another session in the same home joins as the worker with a fresh invite, which binds it there.
    now += minute;
    const rejoined = await fourth.join(await invite("payments/worker"));
    expect([rejoined.joined.exit, rejoined.hook.exit]).toEqual([EXIT.ok, EXIT.ok]);
    expect(rejoined.hook.stdout).not.toContain(SEVERAL);

    // The session it took the position from is told to stop, at its calls and at its start.
    const stopped = await second.toolUse("ok");
    expect([stopped.exit, stopped.started]).toEqual([EXIT.usage, []]);
    // Scoped to the position, since the lines for the session's other positions can follow (#250).
    expect(stopped.stderr).toContain(
      `Stop working as position ${nameOf(worker)}: send and ack nothing more as it, and do not arm its listener.`,
    );
    const resumed = await second.start("resume");
    expect(resumed.stdout).toContain(`Stop working as position ${nameOf(worker)}:`);
    expect(resumed.stdout).not.toContain(charterOf("lead"));

    // The new worker and the lead each act as their own.
    for (const [each, own, other] of [
      [fourth, "worker", "lead"],
      [first, "lead", "worker"],
    ] as const) {
      const started = await each.start("resume");
      expect(started.stdout).toContain(charterOf(own));
      expect(started.stdout).not.toContain(charterOf(other));
      expect(started.stdout).not.toContain("Stop working");
    }
    now += minute;
    expect((await fourth.toolUse("ok")).started).toHaveLength(1);
  }, 30_000);
});
