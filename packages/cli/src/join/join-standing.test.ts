import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer, issuedStandingInviteAnswer } from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serverFrom } from "../configuration/configuration.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";
import { harnessFrom, STANDING_SENTENCES } from "../standing/standing.ts";
import { keepStop } from "../state/kept-heartbeat.ts";
import { joinedFile } from "../state/kept-join.ts";
import { standingFile, standingFolder } from "../state/kept-standing.ts";
import { findState } from "../state/state.ts";

// `politburo join --standing` run in-process against the core over real HTTP
// on the loopback (#491). Each test answers report-in at the boundary, so it
// can give any answer #490's routes give without issuing an invite first: with the
// answer a real report-in gave for a code the world issued, or with a
// refusal the design names, and reads the request the CLI sent.

// A placeholder of the form a proxy that fills secrets gives a program (the owners' test on #483).
const PLACEHOLDER = "__SECRET[codex_secret_0a1b2c3d]__";
const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { worker: { role: "worker" } } } };

let server: LoopbackServer;
let root: string;
let home: string;
let interceptions: ((seen: SeenRequest) => Interception | undefined)[];
let commands = 0;
// The time the server serves each call at, which a test of expiry moves on.
let clock = 10_000;

beforeEach(async () => {
  interceptions = [];
  clock = 10_000;
  server = await loopbackServer({
    intercept: (seen) => interceptions.map((intercept) => intercept(seen)).find(Boolean),
    now: () => clock,
  });
  root = mkdtempSync(join(tmpdir(), "politburo-join-standing-"));
  home = join(root, "home");
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const commandId = (prefix: string): string => {
  commands += 1;
  return `${prefix}-${commands}`;
};

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

/** A real report-in's answer for the worker's position, which the boundary gives for a standing join. */
async function joinedAnswer(): Promise<{ readonly body: string; readonly position: string }> {
  const world = server.world("acme");
  world.host.identity.signIn(ADA.person, "ada");
  const applied = await world.post(
    "apply_topology",
    { commandId: commandId("apply"), topology: "build", baseVersion: 0, document: TEAM },
    ADA,
  );
  const [position] = appliedTopologyAnswer.parse(resultOf(applied)).positions;
  if (position === undefined) throw new Error("The team has one position");
  const issued = await world.post(
    "issue_enrolment_code",
    { commandId: commandId("issue"), topology: "build", position: position.id },
    ADA,
  );
  const code = issuedEnrolmentCodeAnswer.parse(resultOf(issued)).code;
  const reported = await world.post("report_in", { commandId: commandId("report"), code });
  resultOf(reported);
  return { body: JSON.stringify(reported.body), position: position.id };
}

/**
 * A standing invite the world really issues, for a role of `seats` seats in a
 * team of as many workers, so a test's joins are judged by #490's routes
 * rather than answered at the boundary (second review).
 */
async function realInvite(seats: number): Promise<string> {
  const world = server.world("acme");
  world.host.identity.signIn(ADA.person, "ada");
  const workers = Object.fromEntries(
    Array.from({ length: seats }, (_, index) => [`worker-${index + 1}`, { role: "worker" }]),
  );
  const applied = await world.post(
    "apply_topology",
    {
      commandId: commandId("apply"),
      topology: "build",
      baseVersion: 0,
      document: { ...TEAM, teams: { payments: workers } },
    },
    ADA,
  );
  resultOf(applied);
  const issued = await world.post(
    "issue_standing_invite",
    {
      commandId: commandId("standing"),
      topology: "build",
      covers: { kind: "role", team: "payments", role: "worker", seats },
    },
    ADA,
  );
  return issuedStandingInviteAnswer.parse(resultOf(issued)).code;
}

/** The file this home keeps conversation-1's standing join under, for `topology`. */
// A file's text, or absent when there is none: a run may take the claim away between a look and a read.
function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function standingFileFor(topology: string): string {
  const parsed = serverFrom({
    env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme" },
    url: undefined,
    workspace: undefined,
  });
  const harness = harnessFrom({ CLAUDE_CODE_SESSION_ID: "conversation-1" });
  if (!parsed.ok || harness === undefined) throw new Error("The test's server and harness id parse");
  return standingFile(home, { server: parsed.value, topology, harness });
}

/** The position a join printed it holds, by the name a run prints. */
const joinedAs = (ran: Ran): string | undefined => /payments\/worker-\d/u.exec(ran.stdout)?.[0];

const reportIns = (): readonly SeenRequest[] => server.seen.filter((seen) => seen.path.endsWith("/v1/report_in"));

function bodyOf(seen: SeenRequest | undefined): Record<string, unknown> {
  if (seen === undefined) throw new Error("No report-in was sent");
  const value: unknown = JSON.parse(seen.body);
  if (typeof value !== "object" || value === null) throw new Error("A report-in's body is an object");
  return Object.fromEntries(Object.entries(value));
}

const answering = (status: number, body: string) => (seen: SeenRequest) =>
  seen.path.endsWith("/v1/report_in") ? ({ kind: "answer", status, body } as const) : undefined;

const refusing = (code: string, fields: Readonly<Record<string, unknown>> = {}) =>
  answering(409, JSON.stringify({ error: { code, ...fields } }));

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

/** Runs the CLI in-process with a standing invite's settings, and those the test gives over them. */
async function cli(
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
  given: {
    readonly outputClosed?: true;
    readonly sleep?: () => void | Promise<void>;
    readonly now?: () => number;
  } = {},
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: {
      POLITBURO_HOME: home,
      POLITBURO_STANDING_INVITE: PLACEHOLDER,
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_TOPOLOGY: "build",
      CLAUDE_CODE_SESSION_ID: "conversation-1",
      ...env,
    },
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new Uint8Array()),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    print: (text) => {
      if (given.outputClosed === true) return Promise.resolve({ unwritten: "EPIPE" });
      io.stdout(text);
      return Promise.resolve("written");
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: async () => {
      await given.sleep?.();
    },
    now: given.now ?? (() => 10_000),
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => "started",
    newCommandId: () => commandId("cli"),
  };
  const exit = await run(io, "1.2.3");
  return { exit, stdout, stderr };
}

/** What the refusal says of unsetting the variable read first. */
const FIRST_UNSET =
  "Unset it to send the first of CODEX_THREAD_ID and POLITBURO_HARNESS_ID that is set instead, or no id if neither is";
describe("join --standing", () => {
  it("sends the invite unchanged in report-in's credential field, square brackets and all, and nowhere else", async () => {
    const { body, position } = await joinedAnswer();
    const before = server.seen.length;
    interceptions.push(answering(200, body));

    const ran = await cli(["join", "--standing"]);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    const sent = reportIns().slice(-1)[0];
    expect(bodyOf(sent)).toEqual({
      commandId: expect.any(String),
      code: PLACEHOLDER,
      harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-1" },
    });
    for (const seen of server.seen.slice(before)) {
      expect(seen.path).not.toContain("codex_secret");
      expect(JSON.stringify(seen.headers)).not.toContain("codex_secret");
      if (!seen.path.endsWith("/v1/report_in")) expect(seen.body).not.toContain("codex_secret");
    }
    expect(ran.stdout + ran.stderr).not.toContain("codex_secret");
    expect(ran.stdout).toContain(position);
    for (const name of readdirSync(standingFolder(home))) {
      expect(readFileSync(join(standingFolder(home), name), "utf8")).not.toContain("codex_secret");
    }
  });

  it("sends the session it kept under the harness id on the next join, as a new command, and goes on with it when the server says it is its own", async () => {
    const { body, position } = await joinedAnswer();
    interceptions.push(answering(200, body));
    await cli(["join", "--standing"]);
    const first = bodyOf(reportIns().slice(-1)[0]);
    interceptions.length = 0;
    interceptions.push(refusing("standing_invite_already_joined"));

    const ran = await cli(["join", "--standing"]);

    const second = bodyOf(reportIns().slice(-1)[0]);
    expect(second.commandId).not.toBe(first.commandId);
    expect(second).toEqual({
      commandId: expect.any(String),
      code: PLACEHOLDER,
      harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-1" },
      session: { position, generation: expect.any(Number) },
    });
    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(ran.stderr).not.toContain("refused");
    expect(ran.stdout).toContain(position);
  });

  it("gives another conversation in the home neither the first one's command id nor its session", async () => {
    const { body } = await joinedAnswer();
    interceptions.push(answering(200, body));
    await cli(["join", "--standing"]);
    const first = bodyOf(reportIns().slice(-1)[0]);

    await cli(["join", "--standing"], { CLAUDE_CODE_SESSION_ID: "conversation-2" });

    const second = bodyOf(reportIns().slice(-1)[0]);
    expect(second.commandId).not.toBe(first.commandId);
    expect(second.session).toBeUndefined();
    expect(second.harness).toEqual({ variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-2" });
  });

  it("says a join that found no seat in plain words, with the minute to try again, and sends the next as a new command", async () => {
    interceptions.push(refusing("standing_invite_no_position", { invite: "standing-1", retryAt: 120_000 }));

    const ran = await cli(["join", "--standing"]);
    await cli(["join", "--standing"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain("refused: standing_invite_no_position");
    expect(ran.stderr).toContain(STANDING_SENTENCES.standing_invite_no_position);
    expect(ran.stderr).toMatch(/Try again from: 1970-01-01/);
    expect(ran.stderr).toContain("without waiting for another prompt");
    const [first, second] = reportIns().map(bodyOf);
    expect(second?.commandId).not.toBe(first?.commandId);
  });

  it.each([
    "enrolment_code_invalid",
    "standing_invite_outdated",
    "standing_invite_direct_not_allowed",
    "standing_invite_issuer_gone",
  ] as const)("says %s in plain words", async (code) => {
    interceptions.push(refusing(code));

    const ran = await cli(["join", "--standing"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain(STANDING_SENTENCES[code]);
  });

  it("says what the home keeps could not be read, and sends nothing, when its standing joins' folder cannot be read", async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(standingFolder(home), "");
    const before = reportIns().length;

    const ran = await cli(["join", "--standing"]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toContain("could not be read");
    expect(reportIns()).toHaveLength(before);
  });

  it("takes the invite's own topology when the variable names another, and says to set the variable", async () => {
    const { body, position } = await joinedAnswer();
    interceptions.push(answering(200, body));

    const ran = await cli(["join", "--standing"], { POLITBURO_TOPOLOGY: "ops" });

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(ran.stdout).toContain(position);
    expect(ran.stderr).toContain(
      "this standing invite is for topology build, not the ops that POLITBURO_TOPOLOGY names",
    );
  });

  it.each([1, 2])(
    "gives the same session back to a conversation that set the variable as the join advised, with an invite of %i seats",
    async (seats) => {
      const invite = await realInvite(seats);
      const settings = { POLITBURO_STANDING_INVITE: invite };
      const first = await cli(["join", "--standing"], { ...settings, POLITBURO_TOPOLOGY: "ops" });
      expect(first.exit, first.stderr).toBe(EXIT.ok);
      expect(first.stderr).toContain("Set POLITBURO_TOPOLOGY to build");

      const again = await cli(["join", "--standing"], settings);

      expect(again.exit, again.stderr).toBe(EXIT.ok);
      expect(bodyOf(reportIns().slice(-1)[0]).session).toEqual({ position: expect.any(String), generation: 1 });
      expect(joinedAs(again)).toBe(joinedAs(first));
    },
  );

  it("takes away whatever id is kept under the invite's own topology when it keeps the session there, so no replay of it binds a seat older than this one (second review)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2) };
    expect((await cli(["join", "--standing"], settings)).exit).toBe(EXIT.ok);
    // An id sent under another topology, kept there by a run that ended before its answer.
    const own = standingFileFor("build");
    const kept: { join: Record<string, unknown> } = JSON.parse(readFileSync(own, "utf8"));
    writeFileSync(own, JSON.stringify({ ...kept, join: { ...kept.join, commandId: "cli-elsewhere" } }));

    const ran = await cli(["join", "--standing"], { ...settings, POLITBURO_TOPOLOGY: "ops" });

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    const after: { join: Record<string, unknown> } = JSON.parse(readFileSync(own, "utf8"));
    expect(after.join.session).toEqual({ position: expect.any(String), generation: expect.any(Number) });
    expect(after.join).not.toHaveProperty("commandId");
  });

  it("keeps the command id until the session is kept under the invite's topology too, so a run again after a failed write still finds it there (issue #516)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2) };
    // A folder in the place of the record under the invite's own topology, so that write alone fails.
    const blocked = standingFileFor("build");
    mkdirSync(join(blocked, "in-the-way"), { recursive: true });
    const failed = await cli(["join", "--standing"], { ...settings, POLITBURO_TOPOLOGY: "ops" });
    expect(failed.exit).toBe(EXIT.fault);
    rmSync(blocked, { recursive: true });

    const again = await cli(["join", "--standing"], { ...settings, POLITBURO_TOPOLOGY: "ops" });
    const set = await cli(["join", "--standing"], { ...settings, POLITBURO_TOPOLOGY: "build" });

    expect(again.exit, again.stderr).toBe(EXIT.ok);
    expect(set.exit, set.stderr).toBe(EXIT.ok);
    expect(joinedAs(again)).toBeDefined();
    expect(joinedAs(set)).toBe(joinedAs(again));
    expect(bodyOf(reportIns().slice(-1)[0]).session).toEqual({ position: expect.any(String), generation: 1 });
  });

  it("sends one command id for two joins of one conversation that overlap (issue #516)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2) };
    const before = reportIns().length;

    const both = await Promise.all([cli(["join", "--standing"], settings), cli(["join", "--standing"], settings)]);

    const sent = new Set(
      reportIns()
        .slice(before)
        .map((seen) => bodyOf(seen).commandId),
    );
    expect(sent.size, both.map((ran) => ran.stderr).join("\n")).toBe(1);
    expect(both.map(joinedAs)[0]).toBeDefined();
    expect(new Set(both.map(joinedAs)).size).toBe(1);
  });

  it("reads the session again once it holds the claim, so a run that waited on another sends what that one kept (issue #516)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2) };
    const first = await cli(["join", "--standing"], settings);
    expect(first.exit, first.stderr).toBe(EXIT.ok);
    // The record as the first join left it is put aside, and the claim held, so the next run starts reading neither.
    const file = standingFileFor("build");
    const kept = readFileSync(file, "utf8");
    rmSync(file);
    writeFileSync(`${file}.claim`, "10000\n");
    let waited = false;

    const again = await cli(["join", "--standing"], settings, {
      // While it waits on the claim, the other run keeps its session and lets the claim go.
      sleep: () => {
        if (waited) return;
        waited = true;
        writeFileSync(file, kept);
        rmSync(`${file}.claim`);
      },
    });

    expect(waited).toBe(true);
    expect(again.exit, again.stderr).toBe(EXIT.ok);
    expect(bodyOf(reportIns().slice(-1)[0]).session).toEqual({ position: expect.any(String), generation: 1 });
    expect(joinedAs(again)).toBe(joinedAs(first));
  });

  // Each pause moves the run's clock by the steps given, the last repeated. The step to the first pause comes before the
  // run has seen the claim, so it never counts. A claim the run does not take over is let go by its holder at the 20th.
  it.each([
    { name: "10 seconds of steps of 1000", steps: [1_000], pauses: 11 },
    { name: "9999 milliseconds at the 11th pause, then more", steps: [1_000, 999, 1_000], pauses: 12 },
    { name: "steps of 1999, the longest that count", steps: [1_999], pauses: 7 },
    { name: "steps of 2000, which count for nothing", steps: [2_000], pauses: 20 },
    { name: "a jump of an hour, then steps of 1", steps: [1, 3_600_000, 1], pauses: 20 },
    {
      name: "a step back of 9 seconds, which counts for nothing, then steps of 1000",
      steps: [1, -9_000, 1_000],
      pauses: 12,
    },
  ])(
    "takes a claim over once it has watched it in place for 10 seconds of its own ordinary steps, whatever the claim's time says: $name (issue #516, second review)",
    async ({ steps, pauses }) => {
      const settings = { POLITBURO_STANDING_INVITE: await realInvite(1) };
      const claim = `${standingFileFor("build")}.claim`;
      mkdirSync(standingFolder(home), { recursive: true });
      // Written at 0, so a run that judged a claim by its time would take it over at once at its clock of 10000.
      writeFileSync(claim, "0\n");
      let paused = 0;
      let now = 10_000;
      let calledWhileHeld = 0;

      const ran = await cli(["join", "--standing"], settings, {
        sleep: () => {
          paused += 1;
          now += steps[Math.min(paused, steps.length) - 1] ?? 0;
          if (paused === 20 && existsSync(claim)) {
            calledWhileHeld = reportIns().length;
            rmSync(claim);
          }
        },
        now: () => now,
      });

      expect(ran.exit, ran.stderr).toBe(EXIT.ok);
      expect(paused).toBe(pauses);
      expect(calledWhileHeld).toBe(0);
    },
  );

  it("takes over the claim to take a claim over, when a run that ended while taking one left it (second review)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(1) };
    const claim = `${standingFileFor("build")}.claim`;
    mkdirSync(standingFolder(home), { recursive: true });
    writeFileSync(claim, "0\n");
    writeFileSync(`${claim}.taking`, "0\n");
    let paused = 0;
    let now = 10_000;

    const ran = await cli(["join", "--standing"], settings, {
      sleep: () => {
        paused += 1;
        now += 1_000;
      },
      now: () => now,
    });

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    // 10 seconds watching the claim, from the 1st pause to the 11th, then 10 watching the claim left to take it, from
    // the 11th to the 21st; the 22nd's try takes the claim over and the one after holds it.
    expect(paused).toBe(22);
    expect(existsSync(`${claim}.taking`)).toBe(false);
  });

  it("tells the session its position when its claim's wait ends after the server answered (lead's ruling on round two)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(1) };
    const claim = `${standingFileFor("build")}.claim`;
    // The claim is free while the command id is taken, and held once the server has the report-in, by a run whose
    // tries all come too slow to count: the 31st ends the wait, and the claim is gone for whatever comes after.
    let held = false;
    let slow = 0;
    let now = 10_000;
    interceptions.push((seen) => {
      if (seen.path.endsWith("/v1/report_in") && !held) {
        held = true;
        writeFileSync(claim, "0\n");
      }
      return undefined;
    });

    const ran = await cli(["join", "--standing"], settings, {
      sleep: () => {
        if (!held) return;
        slow += 1;
        if (slow === 31) rmSync(claim);
      },
      now: () => {
        if (held && slow <= 31) now += 10_000;
        return now;
      },
    });

    expect([ran.exit, joinedAs(ran)], ran.stderr).toEqual([EXIT.ok, "payments/worker-1"]);
    expect([slow, ran.stderr]).toEqual([31, expect.stringContaining("standing_claim_held")]);
  });

  it("sends nothing and says to let the other run end when the claim stays held before the call (lead's ruling on round two)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(1) };
    mkdirSync(standingFolder(home), { recursive: true });
    writeFileSync(`${standingFileFor("build")}.claim`, "0\n");
    let now = 10_000;

    const ran = await cli(["join", "--standing"], settings, {
      now: () => {
        now += 10_000;
        return now;
      },
    });

    expect([ran.exit, reportIns().length]).toEqual([EXIT.fault, 0]);
    expect(ran.stderr).toContain(
      "(standing_claim_held), so nothing was sent. Let the other run of this conversation end and run",
    );
  });

  it("names the position the session joined when the claim stays held through every keeping after the answer (lead's ruling on round two)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(1) };
    const claim = `${standingFileFor("build")}.claim`;
    let held = false;
    let now = 10_000;
    interceptions.push((seen) => {
      if (seen.path.endsWith("/v1/report_in") && !held) {
        held = true;
        writeFileSync(claim, "0\n");
      }
      return undefined;
    });

    const ran = await cli(["join", "--standing"], settings, {
      now: () => {
        if (held) now += 10_000;
        return now;
      },
    });

    const position = /reported in as position (\S+),/u.exec(ran.stderr)?.[1];
    expect([ran.exit, position !== undefined], ran.stderr).toEqual([EXIT.fault, true]);
    expect(ran.stderr).toContain("(standing_claim_held). Let the other run of this conversation end and run");
    expect(ran.stderr).not.toContain("Make the folder writable");
  });

  it("tells the refusal when its claim's wait ends after the server refused (lead's ruling on round two)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(1) };
    const claim = `${standingFileFor("build")}.claim`;
    let held = false;
    let slow = 0;
    let now = 10_000;
    const refused = refusing("invite_exhausted");
    interceptions.push((seen) => {
      const answer = refused(seen);
      if (answer !== undefined && !held) {
        held = true;
        writeFileSync(claim, "0\n");
      }
      return answer;
    });

    const ran = await cli(["join", "--standing"], settings, {
      sleep: () => {
        if (!held) return;
        slow += 1;
        if (slow === 31) rmSync(claim);
      },
      now: () => {
        if (held && slow <= 31) now += 10_000;
        return now;
      },
    });

    expect(ran.exit).not.toBe(EXIT.ok);
    expect(ran.stderr).toContain("could not be taken away");
    expect(ran.stderr).toContain("invite_exhausted");
  });

  it("sends the command id another run kept first after a retired replay, which keep answers (lead's ruling on round two)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(1) };
    const file = standingFileFor("build");
    let first = true;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/v1/report_in") || !first) return undefined;
      first = false;
      // Another run of the conversation replayed the same retired session and kept its new id first.
      const kept: { join: Record<string, unknown> } = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...kept, join: { ...kept.join, commandId: "cli-other-run" } }));
      return {
        kind: "answer",
        status: 409,
        body: JSON.stringify({ error: { code: "session_position_retired", stop: true } }),
      } as const;
    });

    const ran = await cli(["join", "--standing"], settings);

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(reportIns().map((seen) => bodyOf(seen).commandId)[1]).toBe("cli-other-run");
  });

  it("keeps nothing more beside its id once another run kept its own while it clears a retired state (lead's ruling on PR #519)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2) };
    const first = await cli(["join", "--standing"], settings);
    expect(first.exit, first.stderr).toBe(EXIT.ok);
    // The first join's position retired, which this home was told.
    const retired = await findState({ home, workspace: "acme", position: undefined });
    if (!retired.ok) throw new Error("The first join kept its state");
    await keepStop({ home, session: retired.value, code: "session_position_retired" });
    // Under the variable's topology, an id kept after a retired replay by a CLI before #258, with no position beside it,
    // so the clean-up keeps each state told retired beside it in turn.
    const build = standingFileFor("build");
    const ops = standingFileFor("ops");
    const kept: { format: number; join: Record<string, unknown> } = JSON.parse(readFileSync(build, "utf8"));
    // Without the session, which the next run would send and be told was retired.
    delete kept.join.session;
    writeFileSync(
      ops,
      JSON.stringify({ ...kept, join: { ...kept.join, topology: "ops", commandId: "cli-old", afterRetired: true } }),
    );
    // A folder in the place of the record under the invite's own topology, so the run ends before the session is kept,
    // with the record under the variable's as the clean-up left it.
    rmSync(build);
    mkdirSync(join(build, "in-the-way"), { recursive: true });
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/v1/report_in")) return undefined;
      // Another run of the conversation kept its own id meanwhile, which the clean-up's first keep answers.
      const found: { join: Record<string, unknown> } = JSON.parse(readFileSync(ops, "utf8"));
      writeFileSync(ops, JSON.stringify({ ...found, join: { ...found.join, commandId: "cli-other-run" } }));
      return undefined;
    });

    const ran = await cli(["join", "--standing"], { ...settings, POLITBURO_TOPOLOGY: "ops" });

    expect(ran.exit).toBe(EXIT.fault);
    expect(bodyOf(reportIns().slice(-1)[0]).commandId).toBe("cli-old");
    expect(JSON.parse(readFileSync(ops, "utf8")).join).toMatchObject({ commandId: "cli-other-run" });
  });

  it("leaves another run's id with what that run kept beside it when its clean-up of two retired states succeeds (second review)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(3) };
    expect((await cli(["join", "--standing"], settings)).exit).toBe(EXIT.ok);
    expect((await cli(["join", "--standing"], { ...settings, CLAUDE_CODE_SESSION_ID: "conversation-2" })).exit).toBe(
      EXIT.ok,
    );
    // Both positions retired, which this home was told, so a replay after a retired one clears the two.
    const sessions = join(home, "sessions", "acme");
    const positions = readdirSync(sessions)
      .filter((name) => /^[^.]+\.json$/u.test(name))
      .map((name) => name.replace(/\.json$/u, ""));
    expect(positions).toHaveLength(2);
    for (const position of positions) {
      const state = await findState({ home, workspace: "acme", position });
      if (!state.ok) throw new Error("Each join kept its state");
      await keepStop({ home, session: state.value, code: "session_position_retired" });
    }
    // Under the variable's topology, an id kept after a retired replay by a CLI before #258, with no position beside it.
    const ops = standingFileFor("ops");
    const kept: { format: number; join: Record<string, unknown> } = JSON.parse(
      readFileSync(standingFileFor("build"), "utf8"),
    );
    delete kept.join.session;
    writeFileSync(
      ops,
      JSON.stringify({ ...kept, join: { ...kept.join, topology: "ops", commandId: "cli-old", afterRetired: true } }),
    );
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/v1/report_in")) return undefined;
      // Another run of the conversation kept its own id meanwhile, with the retired position it is to clear.
      const found: { join: Record<string, unknown> } = JSON.parse(readFileSync(ops, "utf8"));
      writeFileSync(
        ops,
        JSON.stringify({
          ...found,
          join: { ...found.join, commandId: "cli-other-run", afterRetired: true, position: "position-b" },
        }),
      );
      return undefined;
    });

    const ran = await cli(["join", "--standing"], { ...settings, POLITBURO_TOPOLOGY: "ops" });

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(ops, "utf8")).join).toMatchObject({
      commandId: "cli-other-run",
      afterRetired: true,
      position: "position-b",
    });
  });

  it("sends one fresh command id, and takes one seat, for four joins of one conversation that start together on a claim a run left, round after round (second review)", async () => {
    const rounds = 40;
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(rounds) };
    const parsed = serverFrom({
      env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme" },
      url: undefined,
      workspace: undefined,
    });
    if (!parsed.ok) throw new Error("The test's server parses");
    mkdirSync(standingFolder(home), { recursive: true });

    for (let round = 1; round <= rounds; round += 1) {
      const conversation = `conversation-round-${round}`;
      const harness = harnessFrom({ CLAUDE_CODE_SESSION_ID: conversation });
      if (harness === undefined) throw new Error("The test's harness id parses");
      const claim = `${standingFile(home, { server: parsed.value, topology: "build", harness })}.claim`;
      writeFileSync(claim, "0\n");
      // One clock for the four, moved on by a pause only while the claim in place is the one a run left and no run
      // is taking it over: four pauses between one run's two readings stay an ordinary step, so each watches the
      // left claim for 10 seconds and would take it. While a run holds a claim of its own, a pause takes a real
      // millisecond and the clock stands, so that claim never looks left, however long a busy machine takes over
      // it (second review: a clock moved on by every pause let a live claim pass 10 seconds while no time passed,
      // and failed 5 of 84 runs with six copies on four cores).
      let now = 10_000;
      const left = (): boolean => !existsSync(`${claim}.taking`) && textOf(claim) === "0\n";
      const timed = {
        sleep: async () => {
          if (left()) now += 250;
          else await new Promise((resolve) => setTimeout(resolve, 1));
        },
        now: () => now,
      };
      const before = reportIns().length;

      const four = await Promise.all(
        Array.from({ length: 4 }, () =>
          cli(["join", "--standing"], { ...settings, CLAUDE_CODE_SESSION_ID: conversation }, timed),
        ),
      );

      // A run that takes the claim only once another kept its session finds the id taken away, and sends a new one
      // with that session, which gives the same seat back: only ids sent with no session could each take a seat.
      const sent = reportIns().slice(before).map(bodyOf);
      const fresh = new Set(sent.filter((body) => body.session === undefined).map((body) => body.commandId));
      expect(fresh.size, `round ${round}: ${four.map((ran) => ran.stderr).join("\n")}`).toBe(1);
      expect(new Set(four.map(joinedAs)).size, `round ${round}`).toBe(1);
    }
    // Forty rounds of four joins take seconds; a race the claim lets through showed in one round of twenty or so.
  }, 60_000);

  it("prints, without a harness id, a line after a failed joined.json write that gives the first seat back and takes no second (issue #516)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2), CLAUDE_CODE_SESSION_ID: "" };
    mkdirSync(join(joinedFile(home), "in-the-way"), { recursive: true });

    const failed = await cli(["join", "--standing"], settings);
    const command = /run `(politburo [^`]+)`/u.exec(failed.stderr)?.[1];
    if (command === undefined) throw new Error(`No command in: ${failed.stderr}`);
    const seated = readdirSync(join(home, "sessions", "acme")).filter((file) => /^[^.]+\.json$/u.test(file));
    const again = await cli(command.split(" ").slice(1), settings);

    expect(failed.exit).toBe(EXIT.fault);
    expect(again.exit, again.stderr).toBe(EXIT.ok);
    expect(seated).toHaveLength(1);
    expect(joinedAs(again)).toBeDefined();
    expect(again.stdout).toContain(seated[0]?.slice(0, -".json".length));
    expect(readdirSync(join(home, "sessions", "acme")).filter((file) => /^[^.]+\.json$/u.test(file))).toEqual(seated);
  });

  it("keeps the take option in that line, so a run that took the seat from a session at work prints it whatever listener runs (issue #516)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2), CLAUDE_CODE_SESSION_ID: "" };
    mkdirSync(join(joinedFile(home), "in-the-way"), { recursive: true });

    const failed = await cli(["join", "--standing", "--take-from-session-at-work"], settings);
    const command = /run `(politburo [^`]+)`/u.exec(failed.stderr)?.[1];
    if (command === undefined) throw new Error(`No command in: ${failed.stderr}`);
    const [name] = readdirSync(join(home, "sessions", "acme")).filter((file) => /^[^.]+\.json$/u.test(file));
    if (name === undefined) throw new Error("The join kept a state");
    const kept: unknown = JSON.parse(readFileSync(join(home, "sessions", "acme", name), "utf8"));
    if (typeof kept !== "object" || kept === null || !("generation" in kept) || !("server" in kept)) {
      throw new Error("A state names its server and generation");
    }
    const position = name.slice(0, -".json".length);
    // The listener of the session the run took the seat from, which has not yet heard that it was taken.
    writeFileSync(
      join(home, "sessions", "acme", `${position}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );
    const again = await cli(command.split(" ").slice(1), settings);

    expect(failed.exit).toBe(EXIT.fault);
    expect(command).toBe(`politburo join --again --position ${position} --take-from-session-at-work`);
    expect(again.exit, again.stderr).toBe(EXIT.ok);
    expect(again.stdout).toContain(position);
  });

  it("keeps the take option in the line a harness id's join prints after a failed joined.json write (second review)", async () => {
    const settings = { POLITBURO_STANDING_INVITE: await realInvite(2) };
    mkdirSync(join(joinedFile(home), "in-the-way"), { recursive: true });

    const failed = await cli(["join", "--standing", "--take-from-session-at-work"], settings);
    const command = /run `(politburo [^`]+)`/u.exec(failed.stderr)?.[1];
    if (command === undefined) throw new Error(`No command in: ${failed.stderr}`);
    const [name] = readdirSync(join(home, "sessions", "acme")).filter((file) => /^[^.]+\.json$/u.test(file));
    if (name === undefined) throw new Error("The join kept a state");
    const kept: unknown = JSON.parse(readFileSync(join(home, "sessions", "acme", name), "utf8"));
    if (typeof kept !== "object" || kept === null || !("generation" in kept) || !("server" in kept)) {
      throw new Error("A state names its server and generation");
    }
    const position = name.slice(0, -".json".length);
    // The listener of the session the run took the seat from, which has not yet heard that it was taken.
    writeFileSync(
      join(home, "sessions", "acme", `${position}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );
    rmSync(joinedFile(home), { recursive: true });
    const again = await cli(command.split(" ").slice(1), settings);

    expect(failed.exit).toBe(EXIT.fault);
    expect(command).toBe("politburo join --standing --take-from-session-at-work");
    expect(again.exit, again.stderr).toBe(EXIT.ok);
    expect(again.stdout).toContain(position);
  });

  it("tells a conversation whose listener runs that it is joined, and to carry on, when it joins again", async () => {
    const invite = await realInvite(1);
    const settings = { POLITBURO_STANDING_INVITE: invite };
    await cli(["join", "--standing"], settings);
    const [name] = readdirSync(join(home, "sessions", "acme")).filter((file) => /^[^.]+\.json$/u.test(file));
    if (name === undefined) throw new Error("The join kept a state");
    const kept: unknown = JSON.parse(readFileSync(join(home, "sessions", "acme", name), "utf8"));
    if (typeof kept !== "object" || kept === null || !("generation" in kept) || !("server" in kept)) {
      throw new Error("A state names its server and generation");
    }
    const position = name.slice(0, -".json".length);
    writeFileSync(
      join(home, "sessions", "acme", `${position}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );

    const again = await cli(["join", "--standing"], settings);

    expect(again.exit, again.stderr).toBe(EXIT.ok);
    expect(again.stdout).toBe(
      `Politburo: this conversation's session is joined already, as position payments/worker-1 (id ${position}), and its listener runs: carry on as that position. If no monitor of this session's own runs for it, or its instructions are gone, run \`politburo join --again --position ${position}\`.\n`,
    );
    expect(again.stderr).toBe("");
  });

  it("sends no session whose state is gone, so the server judges the join and the run goes on", async () => {
    const invite = await realInvite(2);
    const settings = { POLITBURO_STANDING_INVITE: invite };
    const first = await cli(["join", "--standing"], settings);
    for (const file of readdirSync(join(home, "sessions", "acme"))) {
      if (/^[^.]+\.json$/u.test(file)) rmSync(join(home, "sessions", "acme", file));
    }

    const again = await cli(["join", "--standing"], settings);

    expect(again.exit, again.stderr).toBe(EXIT.ok);
    expect(bodyOf(reportIns().slice(-1)[0]).session).toBeUndefined();
    expect(joinedAs(again)).toBeDefined();
    expect(joinedAs(again)).not.toBe(joinedAs(first));
  });

  it("refuses, before any call, to join another workspace from a home whose joined session is still kept", async () => {
    const invite = await realInvite(1);
    const first = await cli(["join", "--standing"], { POLITBURO_STANDING_INVITE: invite });
    expect(first.exit, first.stderr).toBe(EXIT.ok);
    const callsBefore = server.seen.length;

    const elsewhere = await cli(["join", "--standing"], {
      POLITBURO_STANDING_INVITE: invite,
      POLITBURO_WORKSPACE: "globex",
    });

    expect([elsewhere.exit, elsewhere.stdout]).toEqual([EXIT.usage, ""]);
    expect(elsewhere.stderr).toContain("This home joined workspace acme");
    expect(server.seen.length).toBe(callsBefore);
  });

  it("keeps nothing in the home for a join that gives no harness id", async () => {
    const { body } = await joinedAnswer();
    interceptions.push(answering(200, body));

    const ran = await cli(["join", "--standing"], { CLAUDE_CODE_SESSION_ID: "" });

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(bodyOf(reportIns().slice(-1)[0]).harness).toBeUndefined();
    expect(existsSync(standingFolder(home))).toBe(false);
  });

  it.each([
    {
      harness: "conversation-1",
      printed: /run `(politburo join --standing)` again to print what it says, which gives this session back/u,
    },
    { harness: "", printed: /run `(politburo join --again --position [^`]+)` to print what it says\./u },
  ])(
    "prints, when its answer is lost, a command that runs as written and prints the session (harness id $harness)",
    async ({ harness, printed }) => {
      const settings = { POLITBURO_STANDING_INVITE: await realInvite(2), CLAUDE_CODE_SESSION_ID: harness };
      const lost = await cli(["join", "--standing"], settings, { outputClosed: true });
      const command = printed.exec(lost.stderr)?.[1];
      if (command === undefined) throw new Error(`No command in: ${lost.stderr}`);
      const joined = /payments\/worker-\d/u.exec(lost.stderr)?.[0];

      const again = await cli(command.split(" ").slice(1), settings);

      expect(lost.exit).toBe(EXIT.fault);
      expect(again.exit, again.stderr).toBe(EXIT.ok);
      expect(joinedAs(again)).toBe(joined);
      expect(joined).toBeDefined();
    },
  );

  it.each([
    { harness: "conversation-1", says: "Running the command again is safe." },
    { harness: "", says: "running politburo join --standing again is a new join, which may take another seat" },
  ])(
    "says what a run again does when the join's answer is lost on the way back (harness id $harness)",
    async ({ harness, says }) => {
      const settings = { POLITBURO_STANDING_INVITE: await realInvite(2), CLAUDE_CODE_SESSION_ID: harness };
      interceptions.push((seen) => (seen.path.endsWith("/v1/report_in") ? { kind: "lose" } : undefined));

      const lost = await cli(["join", "--standing"], settings);

      expect(lost.exit).toBe(EXIT.fault);
      expect(lost.stderr).toContain(says);
      if (harness === "") {
        expect(lost.stderr).not.toContain("safe");
        // A silent seat stays bound until a later join takes it, and the invites' list shows no held positions.
        expect(lost.stderr).toContain("until a later join takes it, so waiting does not free it");
        expect(lost.stderr).toContain("politburo positions --as-person shows which positions are held");
        expect(lost.stderr).not.toContain("presence window");
        expect(lost.stderr).not.toContain("standing-invites");
      }
    },
  );

  it.each([
    { id: "a", length: 1 },
    { id: "x".repeat(128), length: 128 },
  ])("sends a harness id at the core's bounds, of $length characters (issue #521)", async ({ id }) => {
    const ran = await cli(["join", "--standing"], {
      POLITBURO_STANDING_INVITE: await realInvite(1),
      CLAUDE_CODE_SESSION_ID: id,
    });

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(bodyOf(reportIns()[0]).harness).toEqual({ variable: "CLAUDE_CODE_SESSION_ID", id });
  });

  it.each([
    { variable: "CLAUDE_CODE_SESSION_ID", id: "x".repeat(129), what: "129 characters", unset: FIRST_UNSET },
    { variable: "CLAUDE_CODE_SESSION_ID", id: "an id", what: "a space", unset: FIRST_UNSET },
    {
      variable: "CLAUDE_CODE_SESSION_ID",
      id: "caf\u00e9",
      what: "a character outside printable ASCII",
      unset: FIRST_UNSET,
    },
    {
      variable: "CODEX_THREAD_ID",
      id: "an id",
      what: "a space, in the variable read second",
      unset: "Unset it to send POLITBURO_HARNESS_ID instead, if it is set, or no id if it is not",
    },
    {
      variable: "POLITBURO_HARNESS_ID",
      id: "an id",
      what: "a space, in the variable read last",
      unset: "Unset it to join without one",
    },
  ])(
    "refuses a harness id past the core's bounds, $what, naming its variable and calling nothing (issue #521)",
    async ({ variable, id, unset }) => {
      const ran = await cli(["join", "--standing"], { CLAUDE_CODE_SESSION_ID: "", [variable]: id });

      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).toBe(
        `politburo: ${variable} holds no harness id a standing join can send: one is 1 to 128 printable ASCII characters, with no space. ${unset}; an id set by hand must be new in each conversation.\n`,
      );
      expect(server.seen).toEqual([]);
    },
  );

  it("refuses a bad harness id without falling back to a later variable that holds a good one (issue #521)", async () => {
    const ran = await cli(["join", "--standing"], {
      POLITBURO_STANDING_INVITE: await realInvite(1),
      CLAUDE_CODE_SESSION_ID: "an id",
      POLITBURO_HARNESS_ID: "conversation-1",
    });

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("CLAUDE_CODE_SESSION_ID holds no harness id a standing join can send");
    expect(server.seen).toEqual([]);
  });

  it("names every setting it lacks and calls nothing, taking any text at all but an empty one as the invite", async () => {
    const ran = await cli(["join", "--standing"], {
      POLITBURO_STANDING_INVITE: "",
      POLITBURO_WORKSPACE: "",
      POLITBURO_TOPOLOGY: "",
    });

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain("Not set: POLITBURO_STANDING_INVITE, POLITBURO_WORKSPACE, POLITBURO_TOPOLOGY.");
    expect(server.seen).toEqual([]);
  });

  it("takes no invite, --again or --position beside it", async () => {
    const given = [
      ["join", "--standing", "-"],
      ["join", "--standing", "--again"],
      ["join", "--standing", "--position", "p"],
    ];
    for (const argv of given) expect((await cli(argv)).exit, argv.join(" ")).toBe(EXIT.usage);
    expect(server.seen).toEqual([]);
  });

  it("is never run by the session-start hook because the variable is set", async () => {
    const ran = await cli(["hook", "session-start"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(server.seen).toEqual([]);
    expect(existsSync(standingFolder(home))).toBe(false);
  });

  it("takes a seat a revoked invite stranded back by an ordinary enrolment code for its position, where no new invite can (the owners' condition on #503)", async () => {
    const world = server.world("acme");
    world.host.identity.signIn(ADA.person, "ada");
    const applied = await world.post(
      "apply_topology",
      { commandId: commandId("apply"), topology: "build", baseVersion: 0, document: TEAM },
      ADA,
    );
    const [seat] = appliedTopologyAnswer.parse(resultOf(applied)).positions;
    if (seat === undefined) throw new Error("The team has one position");
    const invite = async (): Promise<{ readonly id: string; readonly code: string }> =>
      issuedStandingInviteAnswer.parse(
        resultOf(
          await world.post(
            "issue_standing_invite",
            {
              commandId: commandId("standing"),
              topology: "build",
              covers: { kind: "role", team: "payments", role: "worker", seats: 1 },
            },
            ADA,
          ),
        ),
      );
    const old = await invite();
    const joined = await cli(["join", "--standing"], { POLITBURO_STANDING_INVITE: old.code });
    expect(joined.exit, joined.stderr).toBe(EXIT.ok);
    expect(joined.stdout).toContain(seat.id);
    resultOf(
      await world.post(
        "revoke_standing_invite",
        { commandId: commandId("revoke"), topology: "build", invite: old.id },
        ADA,
      ),
    );
    const next = await invite();

    // The seat is closed to the new invite, from this home and from a new one, as the reviewer found.
    const again = await cli(["join", "--standing"], { POLITBURO_STANDING_INVITE: next.code });
    expect(again.exit).not.toBe(EXIT.ok);
    expect(again.stdout + again.stderr).toContain("held_by_another_credential");
    home = join(root, "other-home");
    const elsewhere = await cli(["join", "--standing"], { POLITBURO_STANDING_INVITE: next.code });
    expect(elsewhere.stdout + elsewhere.stderr).toContain("held_by_another_credential");

    // An ordinary code from the owner for the position takes the seat, in a home of its own.
    const code = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: commandId("issue"), topology: "build", position: seat.id },
          ADA,
        ),
      ),
    ).code;
    home = join(root, "enrolled-home");
    const enrolled = await cli(["enrol"], { POLITBURO_ENROLMENT_CODE: code });

    expect(enrolled.exit, enrolled.stderr).toBe(EXIT.ok);
    expect(enrolled.stdout).toContain(seat.id);
  });

  it("takes a seat an expired invite stranded back by an ordinary enrolment code for its position, where no new invite can (the lead's ruling on #503)", async () => {
    const day = 86_400_000;
    const world = server.world("acme");
    world.host.identity.signIn(ADA.person, "ada");
    const applied = await world.post(
      "apply_topology",
      { commandId: commandId("apply"), topology: "build", baseVersion: 0, document: TEAM },
      ADA,
    );
    const [seat] = appliedTopologyAnswer.parse(resultOf(applied)).positions;
    if (seat === undefined) throw new Error("The team has one position");
    const invite = async (lifetime: number): Promise<string> =>
      issuedStandingInviteAnswer.parse(
        resultOf(
          await world.post(
            "issue_standing_invite",
            {
              commandId: commandId("standing"),
              topology: "build",
              covers: { kind: "role", team: "payments", role: "worker", seats: 1 },
              lifetime,
            },
            { ...ADA, now: clock },
          ),
        ),
      ).code;
    const old = await invite(day);
    const joined = await cli(["join", "--standing"], { POLITBURO_STANDING_INVITE: old });
    expect(joined.exit, joined.stderr).toBe(EXIT.ok);
    expect(joined.stdout).toContain(seat.id);

    clock += 2 * day;
    const expired = await cli(["join", "--standing"], { POLITBURO_STANDING_INVITE: old });
    expect(expired.stdout + expired.stderr).toContain("standing_invite_expired");
    const next = await invite(30 * day);
    home = join(root, "other-home");
    const elsewhere = await cli(["join", "--standing"], { POLITBURO_STANDING_INVITE: next });
    expect(elsewhere.exit).not.toBe(EXIT.ok);
    expect(elsewhere.stdout + elsewhere.stderr).toContain("held_by_another_credential");

    const code = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: commandId("issue"), topology: "build", position: seat.id },
          { ...ADA, now: clock },
        ),
      ),
    ).code;
    home = join(root, "enrolled-home");
    const enrolled = await cli(["enrol"], { POLITBURO_ENROLMENT_CODE: code });

    expect(enrolled.exit, enrolled.stderr).toBe(EXIT.ok);
    expect(enrolled.stdout).toContain(seat.id);
  });
});
