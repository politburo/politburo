import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer } from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";
import { STANDING_SENTENCES } from "../standing/standing.ts";
import { standingFolder } from "../state/kept-standing.ts";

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

beforeEach(async () => {
  interceptions = [];
  server = await loopbackServer({
    intercept: (seen) => interceptions.map((intercept) => intercept(seen)).find(Boolean),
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
async function cli(argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Ran> {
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
      io.stdout(text);
      return Promise.resolve("written");
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => "started",
    newCommandId: () => commandId("cli"),
  };
  const exit = await run(io, "1.2.3");
  return { exit, stdout, stderr };
}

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
    const [first, second] = reportIns().map(bodyOf);
    expect(second?.commandId).not.toBe(first?.commandId);
  });

  it.each(["standing_invite_outdated", "standing_invite_direct_not_allowed", "standing_invite_issuer_gone"] as const)(
    "says %s in plain words",
    async (code) => {
      interceptions.push(refusing(code));

      const ran = await cli(["join", "--standing"]);

      expect(ran.exit).toBe(EXIT.refused);
      expect(ran.stderr).toContain(STANDING_SENTENCES[code]);
    },
  );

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

  it("keeps nothing in the home for a join that gives no harness id", async () => {
    const { body } = await joinedAnswer();
    interceptions.push(answering(200, body));

    const ran = await cli(["join", "--standing"], { CLAUDE_CODE_SESSION_ID: "" });

    expect(ran.exit, ran.stderr).toBe(EXIT.ok);
    expect(bodyOf(reportIns().slice(-1)[0]).harness).toBeUndefined();
    expect(existsSync(standingFolder(home))).toBe(false);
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
});
