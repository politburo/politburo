import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer } from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { REFUSAL_SENTENCES, REPORT_IN_SENTENCES } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";

// `politburo enrol` run in-process against the core over real HTTP on the
// loopback, with the fake host behind it. Each test sets up its topology
// and codes by calling the routes directly, then runs the command with its
// own arguments, environment, streams and state folder.

const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

// Every byte the command wrote, across every test in this file, and every
// secret it was given or kept, for the search at the end.
const written: string[] = [];
const secrets = new Set<string>();
const printedIds = new Set<string>();

let server: LoopbackServer;
let home: string;
let interceptions: ((seen: SeenRequest, count: number) => Interception | undefined)[];

beforeEach(async () => {
  interceptions = [];
  server = await loopbackServer({
    intercept: (seen, count) => interceptions.map((intercept) => intercept(seen, count)).find(Boolean),
  });
  home = mkdtempSync(join(tmpdir(), "politburo-cli-"));
});
afterEach(async () => {
  await server.close();
  rmSync(home, { recursive: true, force: true });
});

let commands = 0;
const commandId = (prefix: string): string => {
  commands += 1;
  return `${prefix}-${commands}`;
};

/** A workspace with the topology applied by its first owner, and a way to issue codes for its positions. */
async function workspaceWithTopology(workspace = "acme") {
  const world = server.world(workspace);
  world.host.identity.signIn(ADA.person, "ada");
  const applied = await world.post(
    "apply_topology",
    { commandId: commandId("apply"), topology: "build", baseVersion: 0, document: TEAM },
    ADA,
  );
  const positions = appliedTopologyAnswer.parse(resultOf(applied)).positions;
  const positionOf = (key: string): string => {
    const found = positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    return found.id;
  };
  const issue = async (key: string): Promise<string> => {
    const answer = await world.post(
      "issue_enrolment_code",
      { commandId: commandId("issue"), topology: "build", position: positionOf(key) },
      ADA,
    );
    const code = issuedEnrolmentCodeAnswer.parse(resultOf(answer)).code;
    secrets.add(code);
    return code;
  };
  return { world, positionOf, issue };
}

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

type Ran = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdinRead: boolean;
  readonly waits: readonly number[];
};

/** Runs the CLI in-process with the arguments, environment and standard input given. */
async function cli(
  argv: readonly string[],
  given: {
    readonly env?: Readonly<Record<string, string>>;
    readonly stdin?: string;
    readonly stdinIsTerminal?: boolean;
    /** Standard output takes nothing written with `print`, its reader gone or its disk full. */
    readonly outputClosed?: true;
  } = {},
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  let stdinRead = false;
  const waits: number[] = [];
  const io: Io = {
    argv,
    env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: home, ...given.env },
    stdinIsTerminal: given.stdinIsTerminal ?? false,
    stdin: () => {
      stdinRead = true;
      return Promise.resolve(new TextEncoder().encode(given.stdin ?? ""));
    },
    stdout: (text) => {
      stdout += text;
      written.push(text);
    },
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    home: join(home, "user-home"),
    cwd: join(home, "user-home"),
    sleep: (milliseconds) => {
      waits.push(milliseconds);
      return Promise.resolve();
    },
    print: (text) => {
      if (given.outputClosed === true) return Promise.resolve({ unwritten: "EPIPE" });
      io.stdout(text);
      return Promise.resolve("written");
    },
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => {
      madeIds += 1;
      return `cli-${madeIds}`;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr, stdinRead, waits };
}

/** The state kept for a position, read as the file holds it, its secrets noted for the search. */
function stateOf(workspace: string, position: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(join(home, "sessions", workspace, `${position}.json`), "utf8"));
  if (typeof value !== "object" || value === null) throw new Error("State is not an object");
  const state = Object.fromEntries(Object.entries(value));
  const { sessionToken, mailboxToken } = state;
  if (typeof sessionToken === "string") secrets.add(sessionToken);
  if (typeof mailboxToken === "object" && mailboxToken !== null && "text" in mailboxToken) {
    if (typeof mailboxToken.text === "string") secrets.add(mailboxToken.text);
  }
  printedIds.add(position);
  return state;
}

// The command ids enrol made for its report-ins, counted across the file so no two runs share one by chance.
let madeIds = 0;

const enrolWith = (code: string, ...argv: string[]) =>
  cli(["enrol", ...argv], { env: { POLITBURO_ENROLMENT_CODE: code } });

describe("enrol", () => {
  it("ends with the fault code when its output is closed, keeps the state, takes away the claim its lost line carried, and says to enrol again with the same code (#285)", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");

    const claimFile = join(home, "sessions", "acme", `${lead}.binding-claim.json`);

    const ran = await cli(["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code }, outputClosed: true });
    const claimAfterPlain = existsSync(claimFile);
    const json = await cli(["enrol", "--json"], { env: { POLITBURO_ENROLMENT_CODE: code }, outputClosed: true });

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: the session reported in as position payments/lead (id ${lead}), and its state was kept: run politburo enrol again with the same code and options to print what it says, which gives this session back with a new binding claim. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect(stateOf("acme", lead)).toMatchObject({ position: lead, generation: 1 });
    expect(claimAfterPlain).toBe(false);
    expect([json.exit, json.stdout]).toEqual([EXIT.fault, ""]);
    const lines = json.stderr.trimEnd().split("\n");
    expect(JSON.parse(lines.at(-1) ?? "")).toEqual({
      error: { code: "output_closed", reason: "EPIPE", position: lead },
    });
    // On standard error, which the tool-use hook may still read.
    expect(existsSync(claimFile)).toBe(true);
    // The second run, with the same code, gave the same session back.
    expect(stateOf("acme", lead)).toMatchObject({ position: lead, generation: 1 });
  });

  it("given its server by --url and --workspace alone, a closed output's advice to enrol again with the same code works, and prints a new claim (#285)", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    const env = { POLITBURO_URL: "", POLITBURO_WORKSPACE: "", POLITBURO_ENROLMENT_CODE: code };
    const flags = ["--url", server.url, "--workspace", "acme"];

    const lost = await cli(["enrol", ...flags], { env, outputClosed: true });
    const again = await cli(["enrol", ...flags], { env });

    expect([lost.exit, lost.stderr]).toEqual([
      EXIT.fault,
      `politburo: the session reported in as position payments/lead (id ${lead}), and its state was kept: run politburo enrol again with the same code and options to print what it says, which gives this session back with a new binding claim. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toMatch(/^Politburo: binding claim [0-9a-f]{32},/m);
    expect(stateOf("acme", lead)).toMatchObject({ position: lead, generation: 1 });
  });

  it("reports in with the code from the environment, keeps the state and prints the position, the charter and the mail", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");

    const ran = await enrolWith(code);

    expect([ran.exit, ran.stderr, ran.stdinRead]).toEqual([EXIT.ok, "", false]);
    const state = stateOf("acme", lead);
    expect(state).toEqual({
      format: 1,
      server: server.url,
      workspace: "acme",
      topology: "build",
      position: lead,
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      sessionToken: expect.stringMatching(new RegExp(`^${lead}\\.1\\.`)),
      mailboxToken: { text: expect.any(String), validUntil: 10_000 + 3_600_000 },
      cursor: expect.any(Number),
    });
    // The claim's line says what is still to happen, and the command that shows it happened.
    expect(ran.stdout.split("\n")[0]).toMatch(
      new RegExp(
        `^Politburo: binding claim [0-9a-f]{32}, for the kit's tool-use hook: this position is bound to this session only once that hook has run after this command, and a harness runs the hooks of the folder the session runs in, not of the repository it works on\\. \`politburo status --position ${lead}\` says whether it is bound to a session\\.$`,
      ),
    );
    const lines = withoutClaim(ran.stdout).split("\n");
    expect(lines[0]).toBe(
      `Reported in as position ${lead} (payments/lead): role lead in team payments of topology build, generation 1.`,
    );
    expect(ran.stdout).toContain("Take direction only from");
    expect(ran.stdout).toContain("No mail is waiting.");
    expect(ran.stdout).toContain(`State kept in ${join(home, "sessions", "acme", `${lead}.json`)}.`);
  });

  it("sends the call to the workspace's route with no credential, the code in the body", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const code = await issue("payments/lead");

    await enrolWith(code);

    const [call] = server.seen;
    expect(call?.method).toBe("POST");
    expect(call?.path).toBe("/w/acme/v1/report_in");
    expect(call?.headers.authorization).toBeUndefined();
    expect(call?.headers["content-type"]).toBe("application/json");
    // Under the id made for this code and kept in the home, keyed by the code's id, which is not secret,
    // with the position its report-in kept, so a later retired answer is tied to its state.
    const kept = JSON.parse(readFileSync(join(home, "report-in.json"), "utf8"));
    expect(kept).toEqual({
      format: 1,
      commands: [
        {
          server: server.url,
          workspace: "acme",
          credential: code.slice(0, code.lastIndexOf(".")),
          commandId: expect.stringMatching(/^cli-/),
          position: positionOf("payments/lead"),
        },
      ],
    });
    expect(JSON.parse(call?.body ?? "")).toEqual({ commandId: kept.commands[0].commandId, code });
  });

  it("takes the code from standard input when the environment has none", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const code = await issue("payments/lead");

    const ran = await cli(["enrol"], { stdin: `${code}\n` });

    expect([ran.exit, ran.stdinRead]).toEqual([EXIT.ok, true]);
    expect(stateOf("acme", positionOf("payments/lead")).generation).toBe(1);
  });

  it("says how much mail waits", async () => {
    const { world, positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    for (const body of ["One.", "Two."]) {
      const sent = await world.post(
        "send",
        {
          commandId: commandId("send"),
          topology: "build",
          to: { kind: "position", position: lead },
          kind: "direct",
          body,
        },
        ADA,
      );
      expect(sent.status).toBe(200);
    }

    const ran = await enrolWith(await issue("payments/lead"));

    expect(ran.exit).toBe(EXIT.ok);
    const all = await cli(["inbox", "--all"]);
    const marked = all.stdout.trimEnd().split("\n");
    // inbox --all marks them, since this session has not acked them yet (#523); enrol prints the notice alone.
    expect(marked.every((line) => line.endsWith(" not-acked"))).toBe(true);
    const notices = marked.map((line) => line.slice(0, -" not-acked".length));
    expect(notices).toHaveLength(2);
    // The count, then each delivery report-in handed over, as the listener prints a notice.
    expect(ran.stdout).toContain(
      `\n2 deliveries are waiting. Report-in handed them over, so the listener prints again when it starts those still not acked; one line each, as the listener prints a notice (<delivery> <message> <cursor>):\n${notices.join("\n")}\nState kept in `,
    );
    // The cursor kept is the one report-in gave, past the mail it handed over.
    expect(stateOf("acme", lead).cursor).toBe(Number(notices.at(-1)?.split(" ")[2]));

    const json = await enrolWith(await issue("payments/lead"), "--json");
    const printed: unknown = JSON.parse(json.stdout);
    expect(printed).toMatchObject({
      mail: {
        notices: notices.map((line) => {
          const [delivery, message, cursor] = line.split(" ");
          return { delivery, message, cursor: Number(cursor) };
        }),
        more: false,
      },
    });
  });

  it("says the listener may print the mail too when the same session is given back with its listener's cursor", async () => {
    const { world, positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    expect((await enrolWith(code)).stdout).toContain("\nNo mail is waiting.\n");
    const before = stateOf("acme", lead).cursor;
    const sent = await world.post(
      "send",
      {
        commandId: commandId("send"),
        topology: "build",
        to: { kind: "position", position: lead },
        kind: "direct",
        body: "Not yet printed.",
      },
      ADA,
    );
    expect(sent.status).toBe(200);

    const again = await enrolWith(code);

    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout).toContain(
      "\n1 delivery is waiting. Report-in handed it over, and the listener may print it too, since this session's listener had not passed it: handle it once; one line each, as the listener prints a notice (<delivery> <message> <cursor>):\n",
    );
    // The listener's cursor stays, so it still prints the delivery.
    expect(stateOf("acme", lead).cursor).toBe(before);
    const named = /\n([\w-]+) [\w-]+ \d+\n/.exec(again.stdout)?.[1];
    expect(named).toEqual(expect.any(String));
    const listened = await cli(["listen", "--once"]);
    expect(listened.stdout.startsWith(`${named} `)).toBe(true);
  });

  it("says the listener may print some or all of several deliveries when it had not passed them all", async () => {
    const { world, positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    await enrolWith(code);
    for (const body of ["First.", "Second."]) {
      const sent = await world.post(
        "send",
        {
          commandId: commandId("send"),
          topology: "build",
          to: { kind: "position", position: lead },
          kind: "direct",
          body,
        },
        ADA,
      );
      expect(sent.status).toBe(200);
    }

    const again = await enrolWith(code);

    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout).toContain(
      "\n2 deliveries are waiting. Report-in handed them over, and the listener may print some or all of them too, since this session's listener had not passed them all: handle each once; one line each, as the listener prints a notice (<delivery> <message> <cursor>):\n",
    );
  });

  it("says one delivery is waiting in the singular", async () => {
    const { world, positionOf, issue } = await workspaceWithTopology();
    const sent = await world.post(
      "send",
      {
        commandId: commandId("send"),
        topology: "build",
        to: { kind: "position", position: positionOf("payments/lead") },
        kind: "direct",
        body: "One.",
      },
      ADA,
    );
    expect(sent.status).toBe(200);

    const ran = await enrolWith(await issue("payments/lead"));

    expect(ran.stdout).toContain(
      "\n1 delivery is waiting. Report-in handed it over, so the listener prints it again when it starts while it is not acked; one line each, as the listener prints a notice (<delivery> <message> <cursor>):\n",
    );
  });

  it("prints the whole answer as JSON with --json, with neither token", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");

    const ran = await enrolWith(await issue("payments/lead"), "--json");

    expect(ran.exit).toBe(EXIT.ok);
    const printed: unknown = JSON.parse(ran.stdout);
    expect(printed).toEqual({
      position: lead,
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      charters: [
        expect.objectContaining({ topology: "build", role: "lead", team: "payments", text: expect.any(String) }),
      ],
      mailboxToken: { validUntil: 10_000 + 3_600_000 },
      mail: { notices: [], next: stateOf("acme", lead).cursor, more: false, returns: [], moreReturns: false },
    });
    expect(ran.stdout.trimEnd().split("\n")).toHaveLength(1);
    // The binding claim goes to standard error as JSON, one line, the kept claim's text, for the tool-use hook to find.
    const kept = JSON.parse(readFileSync(join(home, "sessions", "acme", `${lead}.binding-claim.json`), "utf8")).claim;
    expect(ran.stderr).toBe(`${JSON.stringify({ bindingClaim: kept })}\n`);
    expect(kept).toMatch(/^[0-9a-f]{32}$/);
  });

  it("escapes every control in the server's text, plain and with --json, the JSON parsing back to the server's text", async () => {
    // A charter's names come from a topology file a person wrote: an escape,
    // a C1 control that also begins a terminal sequence, and DEL, which
    // JSON.stringify leaves as they are.
    const hostile = "\u001b[31m\u009b2J\u007f";
    const charter = {
      topology: "build",
      version: 1,
      team: `payments${hostile}`,
      role: `lead${hostile}`,
      directedBy: [{ team: `ops${hostile}`, role: `chief${hostile}` }],
      messagedOnlyBy: [],
      mayDirect: [],
      mayMessage: [],
      mayReadThreadsOf: [],
      directedByPeople: [`owner${hostile}`],
      messagedOnlyByPeople: [],
      mayDirectPeople: [],
      mayMessagePeople: [],
      text: `Role charter: lead${hostile} in payments${hostile}.\n\tWho may direct you: chief${hostile}.`,
    };
    const answer = {
      position: "lead-1",
      key: `payments/lead${hostile}`,
      team: `payments${hostile}`,
      role: `lead${hostile}`,
      generation: 1,
      charters: [charter],
      token: "lead-1.1.0000",
      mailboxToken: { text: "lead-1.1.10000.0000", validUntil: 1 },
      mail: { notices: [], next: 0, more: false },
    };
    interceptions.push(() => ({ kind: "answer", status: 200, body: JSON.stringify({ result: answer }) }));

    const plain = await enrolWith("nobody.0000");
    rmSync(join(home, "sessions"), { recursive: true, force: true });
    const json = await enrolWith("nobody.0000", "--json");

    expect([plain.exit, json.exit]).toEqual([EXIT.ok, EXIT.ok]);
    for (const control of ["\u001b", "\u009b", "\u007f"]) {
      expect(plain.stdout).not.toContain(control);
      expect(json.stdout).not.toContain(control);
    }
    // The charter's own layout survives: its newline and tab are not controls a terminal acts on.
    expect(plain.stdout).toContain("\n\tWho may direct you: chief\\x1b[31m\\u009b2J\\x7f.");
    expect(plain.stdout).toContain("role lead\\x1b[31m\\u009b2J\\x7f in team payments\\x1b[31m");
    const { token: _token, mailboxToken: _mailboxToken, ...rest } = answer;
    expect(JSON.parse(json.stdout)).toEqual({ ...rest, mailboxToken: { validUntil: 1 } });
  });

  it("replaces the state when the same position enrols again, and leaves another position's and another workspace's alone", async () => {
    const acme = await workspaceWithTopology("acme");
    const other = await workspaceWithTopology("other");
    const lead = acme.positionOf("payments/lead");
    const worker = acme.positionOf("payments/worker");
    expect((await enrolWith(await acme.issue("payments/lead"))).exit).toBe(EXIT.ok);
    expect((await enrolWith(await acme.issue("payments/worker"))).exit).toBe(EXIT.ok);
    expect(
      (
        await cli(["enrol", "--workspace", "other"], {
          env: { POLITBURO_ENROLMENT_CODE: await other.issue("payments/lead") },
        })
      ).exit,
    ).toBe(EXIT.ok);
    const workerBefore = readFileSync(join(home, "sessions", "acme", `${worker}.json`), "utf8");
    const otherFile = join(home, "sessions", "other", `${other.positionOf("payments/lead")}.json`);
    const otherBefore = readFileSync(otherFile, "utf8");
    const first = stateOf("acme", lead);

    const ran = await enrolWith(await acme.issue("payments/lead"));

    expect(ran.exit).toBe(EXIT.ok);
    const second = stateOf("acme", lead);
    expect(second.generation).toBe(2);
    expect(second.sessionToken).not.toBe(first.sessionToken);
    expect(readFileSync(join(home, "sessions", "acme", `${worker}.json`), "utf8")).toBe(workerBefore);
    expect(readFileSync(otherFile, "utf8")).toBe(otherBefore);
    // Written beside and renamed: nothing is left behind.
    expect(readdirSync(join(home, "sessions", "acme")).sort()).toEqual(
      [
        `${lead}.json`,
        `${lead}.charter.json`,
        `${lead}.binding-claim.json`,
        `${worker}.json`,
        `${worker}.charter.json`,
        `${worker}.binding-claim.json`,
      ].sort(),
    );
  });

  it("keeps the state readable by its user alone", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");

    await enrolWith(await issue("payments/lead"));

    const mode = (path: string): number => statSync(path).mode & 0o777;
    expect(mode(join(home, "sessions", "acme", `${lead}.json`))).toBe(0o600);
    expect(mode(join(home, "sessions", "acme"))).toBe(0o700);
    expect(mode(join(home, "sessions"))).toBe(0o700);
  });

  it("keeps state under .politburo in the user's home when POLITBURO_HOME is not set", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");

    const ran = await cli(["enrol"], {
      env: { POLITBURO_HOME: "", POLITBURO_ENROLMENT_CODE: await issue("payments/lead") },
    });

    expect(ran.exit).toBe(EXIT.ok);
    const folder = join(home, "user-home", ".politburo");
    expect(statSync(join(folder, "sessions", "acme", `${lead}.json`)).isFile()).toBe(true);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
  });

  it("takes the server and the workspace from flags over the environment", async () => {
    const { issue } = await workspaceWithTopology("flagged");
    const code = await issue("payments/lead");

    const ran = await cli(["enrol", "--url", server.url, "--workspace", "flagged"], {
      env: { POLITBURO_URL: "https://politburo.example.org", POLITBURO_ENROLMENT_CODE: code },
    });

    expect(ran.exit).toBe(EXIT.ok);
    expect(server.seen.at(-1)?.path).toBe("/w/flagged/v1/report_in");
  });
});

describe("enrol's endings", () => {
  it("is a usage error with no code", async () => {
    const ran = await cli(["enrol"], { stdin: "  \n" });

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toContain("No enrolment code");
  });

  it("refuses a code given as an argument, without repeating it", async () => {
    const { issue } = await workspaceWithTopology();
    const code = await issue("payments/lead");

    for (const argv of [
      ["enrol", code],
      ["enrol", `--code=${code}`],
      ["enrol", "--code", code],
    ]) {
      const ran = await cli(argv);
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).not.toContain(code);
    }
    expect(server.seen.filter((seen) => seen.path.endsWith("/report_in"))).toEqual([]);
  });

  it("is a usage error with no server or no workspace, or one that is malformed", async () => {
    const cases: readonly Readonly<Record<string, string>>[] = [
      { POLITBURO_URL: "" },
      { POLITBURO_WORKSPACE: "" },
      { POLITBURO_URL: "ftp://politburo.example.org" },
      { POLITBURO_URL: "https://user:pass@politburo.example.org" },
      { POLITBURO_WORKSPACE: "../acme" },
    ];
    for (const env of cases) {
      const ran = await cli(["enrol"], { env: { POLITBURO_ENROLMENT_CODE: "code-1.abc", ...env } });
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).not.toContain("pass@");
    }
    expect(server.seen).toEqual([]);
  });

  it("ends with the refusal's code and a hint for a code another client already used", async () => {
    const { world, issue } = await workspaceWithTopology();
    const code = await issue("payments/lead");
    expect((await world.post("report_in", { commandId: "another-client", code })).status).toBe(200);

    const ran = await enrolWith(code);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(
      "politburo: refused: enrolment_code_used\nA code is used once: ask an owner or admin of the topology for a new one.\n",
    );
  });

  it.each(["same", "different", "missing", "legacy", "other harness", "invalid"])(
    "recognises only the returning conversation with its listed listener (%s)",
    async (kind) => {
      const { world, positionOf, issue } = await workspaceWithTopology();
      const lead = positionOf("payments/lead");
      const code = await issue("payments/lead");
      const first = kind === "invalid" ? "invalid id" : "synthetic-returning-thread";
      const next = kind === "different" ? "synthetic-other-thread" : first;
      const env: Record<string, string> = { POLITBURO_ENROLMENT_CODE: code };
      if (kind !== "missing") env[kind === "other harness" ? "POLITBURO_HARNESS_ID" : "CODEX_THREAD_ID"] = next;
      expect((await enrolWith(code)).exit).toBe(EXIT.ok);
      stateOf("acme", lead);
      const file = join(home, "sessions", "acme", `${lead}.listener.json`);
      await world.post(
        "send",
        {
          commandId: commandId("send"),
          topology: "build",
          to: { kind: "position", position: lead },
          kind: "direct",
          body: "Wake",
        },
        ADA,
      );
      // Capture the actual promise while the loopback receives, then replay it
      // while this same process is still listed. A listener with no id writes the legacy form.
      let listening = "";
      interceptions.push(() => {
        if (existsSync(file)) listening = readFileSync(file, "utf8");
        return undefined;
      });
      const listened = await cli(["listen", "--once"], { env: kind === "legacy" ? {} : { CODEX_THREAD_ID: first } });
      interceptions.length = 0;
      expect(listened.exit).toBe(EXIT.ok);
      expect(JSON.parse(listening).state).toBe("listening");
      writeFileSync(file, listening);
      const status = await cli(["status"], { env });
      const again = await cli(["join", "--again"], { env });
      const report = await cli(["enrol"], { env });
      const machineStatus = await cli(["status", "--json"], { env });
      const machineReport = await cli(["enrol", "--json"], { env });
      const own = kind === "same";
      expect(status.exit).toBe(EXIT.ok);
      expect.soft(status.stdout.includes("a session takes its mail")).toBe(!own);
      expect.soft(JSON.parse(machineStatus.stdout).atWork === true).toBe(!own);
      for (const result of [again, report, machineReport]) expect.soft(result.exit).toBe(own ? EXIT.ok : EXIT.refused);
      for (const result of [listened, status, again, report, machineStatus, machineReport]) {
        const text = result.stdout + result.stderr;
        expect(text.includes(first) || text.includes(next)).toBe(false);
      }
      if (own) {
        for (const result of [status, again, report]) {
          expect(result.stdout.includes(`listener process ${process.pid}`)).toBe(true);
          expect(result.stdout.includes("Now arm the listener")).toBe(false);
        }
        expect.soft(status.stdout.includes("a binding claim waits")).toBe(true);
        expect.soft(status.stdout.includes("after this listener exits and any pending claim lapses")).toBe(true);
        expect.soft(status.stdout.includes("--take-from-session-at-work")).toBe(false);
        expect(again.stdout.includes("Standing instructions")).toBe(true);
        expect(JSON.parse(machineReport.stderr).ownListener).toBe(process.pid);
        expect(again.stdout.includes("binding claim")).toBe(false);
        expect(report.stdout.includes("binding claim")).toBe(false);
        expect(JSON.parse(machineStatus.stdout).ownListener).toBe(process.pid);
        // An enrol-only home does not remember the server named by flags.
        const flags = ["enrol", "--url", server.url, "--workspace", "acme"];
        const bare = { ...env, POLITBURO_URL: "", POLITBURO_WORKSPACE: "" };
        const lost = await cli(flags, { env: bare, outputClosed: true });
        expect(lost.exit).toBe(EXIT.fault);
        expect.soft(lost.stderr).toContain("same code and options");
        expect.soft(lost.stderr).not.toContain("new binding claim");
        const retry = await cli(flags, { env: bare });
        expect(retry.exit).toBe(EXIT.ok);
        expect.soft(retry.stdout).not.toContain("binding claim");
        expect.soft(retry.stdout).toContain("set POLITBURO_URL and POLITBURO_WORKSPACE");
        const command = /`politburo (join --again --position [^`]+)`/.exec(retry.stdout)?.[1];
        if (!command) throw new Error("Missing return command");
        const read = await cli(command.split(" "), {
          env: { ...bare, POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme" },
        });
        expect(read.exit).toBe(EXIT.ok);
        expect(read.stdout.includes("Standing instructions")).toBe(true);
        for (const result of [lost, retry, read]) expect((result.stdout + result.stderr).includes(first)).toBe(false);
      } else {
        expect(JSON.parse(machineReport.stderr).error.code).toBe("session_at_work");
      }
      expect(readFileSync(file, "utf8") === listening).toBe(true);
      if (own) {
        const claim = join(home, "sessions", "acme", `${lead}.binding-claim.json`);
        rmSync(claim);
        const unbound = await cli(["status"], { env });
        expect.soft(unbound.stdout.includes("bound to no session")).toBe(true);
        expect.soft(unbound.stdout.includes("after this listener exits")).toBe(true);
        expect(existsSync(claim)).toBe(false);
        rmSync(file);
        const recovered = await cli(["join", "--again"], { env });
        expect(recovered.exit).toBe(EXIT.ok);
        expect(existsSync(claim)).toBe(true);
      }
    },
  );

  it("ends as a refusal, printing the paragraph alone and keeping no claim, when the same code gives back a session whose listener runs here, in text and JSON (#380 reopened)", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    expect((await enrolWith(code)).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    for (const name of readdirSync(folder)) if (name.endsWith(".binding-claim.json")) rmSync(join(folder, name));
    const kept = stateOf("acme", lead);
    writeFileSync(
      join(folder, `${lead}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position: lead, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );

    const again = await enrolWith(code);
    const json = await enrolWith(code, "--json");

    expect([again.exit, again.stdout]).toEqual([EXIT.refused, ""]);
    expect(again.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(again.stderr).toMatch(
      new RegExp(
        `^Politburo: This enrol gave back the session this home keeps for position payments/lead \\(id ${lead}\\), `,
        "u",
      ),
    );
    expect(again.stderr).not.toContain("listen");
    // A code takes one session, so the line for a role invite's second session is join's alone.
    expect(again.stderr).not.toContain("home of its own");
    expect(again.stderr).toContain(
      "run the same enrol again, its code given as before, adding `--take-from-session-at-work`, which binds",
    );
    expect([json.exit, json.stdout]).toEqual([EXIT.refused, ""]);
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "session_at_work", position: lead } });
    expect(readdirSync(folder).filter((name) => name.endsWith(".binding-claim.json"))).toEqual([]);

    // The session at work runs its own enrol again to read what only a report-in reads, and is given its texts.
    const taken = await enrolWith(code, "--take-from-session-at-work");
    expect([taken.exit, taken.stderr]).toEqual([EXIT.ok, ""]);
    expect(taken.stdout).toContain(`binding claim`);
    expect(readdirSync(folder).filter((name) => name.endsWith(".binding-claim.json"))).toEqual([
      `${lead}.binding-claim.json`,
    ]);
  });

  it("prints no paragraph when the same code gives back a session whose stop is kept, though its listener runs here (#380 reopened, second review)", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    expect((await enrolWith(code)).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    const kept = stateOf("acme", lead);
    writeFileSync(
      join(folder, `${lead}.listener.json`),
      `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position: lead, generation: kept.generation, id: "run", until: 10_000 + 60_000, machine: thisMachine().name, process: process.pid, state: "listening" })}\n`,
    );
    // A stop the session's own heartbeat kept for this generation, which a report-in run again leaves where it is.
    const stop = `${JSON.stringify({ format: 1, server: kept.server, workspace: "acme", position: lead, generation: kept.generation, code: "session_replaced" })}\n`;
    writeFileSync(join(folder, `${lead}.stop.json`), stop);

    const again = await enrolWith(code);

    // The stop is the session's to read at its next tool call; the paragraph would send it to take a position it lost.
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`Reported in as position ${lead}`);
    expect(readFileSync(join(folder, `${lead}.stop.json`), "utf8")).toBe(stop);
  });

  it("gives the same session back for a code it already redeemed, and keeps the newer state over an older code's", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const first = await issue("payments/lead");
    expect((await enrolWith(first)).exit).toBe(EXIT.ok);
    expect((await enrolWith(first)).exit).toBe(EXIT.ok);
    expect(stateOf("acme", lead).generation).toBe(1);
    expect((await enrolWith(await issue("payments/lead"))).exit).toBe(EXIT.ok);
    const current = readFileSync(join(home, "sessions", "acme", `${lead}.json`), "utf8");

    const old = await enrolWith(first);

    expect([old.exit, old.stdout]).toEqual([EXIT.stop, ""]);
    expect(old.stderr).toContain("this session must stop (session_replaced)");
    expect(readFileSync(join(home, "sessions", "acme", `${lead}.json`), "utf8")).toBe(current);
    expect(stateOf("acme", lead).generation).toBe(2);
    // The stop is the replaced session's: kept beside a later session's state, the hooks would start Node on every tool call.
    expect(existsSync(join(home, "sessions", "acme", `${lead}.stop.json`))).toBe(false);
  });

  it.each([
    ["is gone", (file: string): void => rmSync(file)],
    ["does not read", (file: string): void => writeFileSync(file, "not a state", { mode: 0o600 })],
  ])(
    "changes nothing kept for an older code where the state %s but a later session's charters are kept",
    async (_, spoil) => {
      const { positionOf, issue } = await workspaceWithTopology();
      const lead = positionOf("payments/lead");
      const first = await issue("payments/lead");
      expect((await enrolWith(first)).exit).toBe(EXIT.ok);
      expect((await enrolWith(await issue("payments/lead"))).exit).toBe(EXIT.ok);
      const charters = join(home, "sessions", "acme", `${lead}.charter.json`);
      const current = readFileSync(charters, "utf8");
      const state = join(home, "sessions", "acme", `${lead}.json`);
      spoil(state);
      const spoilt = existsSync(state) ? readFileSync(state, "utf8") : undefined;

      const old = await enrolWith(first);

      expect([old.exit, old.stdout]).toEqual([EXIT.stop, ""]);
      expect(old.stderr).toContain("this session must stop (session_replaced)");
      expect(readFileSync(charters, "utf8")).toBe(current);
      expect(existsSync(state) ? readFileSync(state, "utf8") : undefined).toBe(spoilt);
      expect(existsSync(join(home, "sessions", "acme", `${lead}.stop.json`))).toBe(false);
    },
  );

  it("keeps a stop for the replaced session's own state beside a later session's charters, and changes neither", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const first = await issue("payments/lead");
    expect((await enrolWith(first)).exit).toBe(EXIT.ok);
    const state = join(home, "sessions", "acme", `${lead}.json`);
    const own = readFileSync(state, "utf8");
    expect((await enrolWith(await issue("payments/lead"))).exit).toBe(EXIT.ok);
    const charters = join(home, "sessions", "acme", `${lead}.charter.json`);
    const current = readFileSync(charters, "utf8");
    // As when the later enrol kept its charters and then failed to keep its state.
    writeFileSync(state, own, { mode: 0o600 });

    const old = await enrolWith(first);

    expect([old.exit, old.stdout]).toEqual([EXIT.stop, ""]);
    expect(old.stderr).toContain("this session must stop (session_replaced)");
    expect(readFileSync(charters, "utf8")).toBe(current);
    expect(readFileSync(state, "utf8")).toBe(own);
    expect(JSON.parse(readFileSync(join(home, "sessions", "acme", `${lead}.stop.json`), "utf8"))).toMatchObject({
      position: lead,
      generation: 1,
      code: "session_replaced",
    });
  });

  it.each([
    ["another server's", { server: "https://other.example.org" }],
    ["another workspace's", { workspace: "elsewhere" }],
    ["another position's", { position: "another-position" }],
  ])("replaces %s charters at a later generation where no state is kept", async (_, other) => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    expect((await enrolWith(await issue("payments/lead"))).exit).toBe(EXIT.ok);
    const charters = join(home, "sessions", "acme", `${lead}.charter.json`);
    const kept = JSON.parse(readFileSync(charters, "utf8"));
    writeFileSync(charters, JSON.stringify({ ...kept, ...other, generation: 7 }), { mode: 0o600 });
    rmSync(join(home, "sessions", "acme", `${lead}.json`));

    const ran = await enrolWith(await issue("payments/lead"));

    expect(ran.exit).toBe(EXIT.ok);
    expect(stateOf("acme", lead)).toMatchObject({ server: server.url, generation: 2 });
    expect(JSON.parse(readFileSync(charters, "utf8"))).toMatchObject({ server: server.url, generation: 2 });
  });

  it("replaces state a later generation kept from another server", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const file = join(home, "sessions", "acme", `${lead}.json`);
    expect((await enrolWith(await issue("payments/lead"))).exit).toBe(EXIT.ok);
    const fromElsewhere = { ...stateOf("acme", lead), server: "https://other.example.org", generation: 7 };
    writeFileSync(file, JSON.stringify(fromElsewhere), { mode: 0o600 });

    const ran = await enrolWith(await issue("payments/lead"));

    expect(ran.exit).toBe(EXIT.ok);
    expect(stateOf("acme", lead)).toMatchObject({ server: server.url, generation: 2 });
  });

  it.each([
    ["another position's", { position: "another-position" }],
    ["another workspace's", { workspace: "elsewhere" }],
  ])("replaces %s state at a later generation, copied in under this position's name", async (_, other) => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const file = join(home, "sessions", "acme", `${lead}.json`);
    expect((await enrolWith(await issue("payments/lead"))).exit).toBe(EXIT.ok);
    writeFileSync(file, JSON.stringify({ ...stateOf("acme", lead), ...other, generation: 7 }), { mode: 0o600 });

    const ran = await enrolWith(await issue("payments/lead"));

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(stateOf("acme", lead)).toMatchObject({ workspace: "acme", position: lead, generation: 2 });
  });

  it("says of a code whose position drains that no session takes it, not that this session's own position drains", async () => {
    // Nothing drains a position yet over HTTP (8b), so the server's answer stands in for one.
    interceptions.push(() => ({
      kind: "answer",
      status: 409,
      body: JSON.stringify({ error: { code: "position_draining" } }),
    }));

    const ran = await enrolWith("nobody.0000");

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(`politburo: refused: position_draining\n${REPORT_IN_SENTENCES.position_draining}\n`);
    expect(ran.stderr).not.toContain(REFUSAL_SENTENCES.position_draining);
  });

  it("says of a report-in refused in a closed workspace only that the closing takes nothing away and not to run it again (#455)", async () => {
    interceptions.push(() => ({
      kind: "answer",
      status: 403,
      body: JSON.stringify({ error: { code: "workspace_closed", stop: true } }),
    }));

    const ran = await enrolWith("nobody.0000");

    expect(ran.exit).toBe(EXIT.stop);
    expect(ran.stderr).toBe(
      `politburo: this session must stop (workspace_closed): ${REPORT_IN_SENTENCES.workspace_closed}\n`,
    );
    // Its words, and the session call's, are checked in refusal.test.ts.
  });

  it.each(["constructor", "__proto__"])(
    "reads its own sentences by own key alone, so a code %s prints with no sentence",
    async (code) => {
      // A code is lowercase letters, digits and underscores, so these two of
      // Object's members can come as codes: an index into the table would
      // reach them and print a function's source or an object.
      interceptions.push(() => ({ kind: "answer", status: 409, body: JSON.stringify({ error: { code } }) }));

      const ran = await enrolWith("nobody.0000");

      expect(ran.exit).toBe(EXIT.refused);
      expect(ran.stderr).toBe(`politburo: refused: ${code}\n`);
    },
  );

  it("writes a refusal as JSON with --json", async () => {
    const ran = await enrolWith("nobody.0000", "--json");

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(JSON.parse(ran.stderr)).toEqual({ error: { code: "enrolment_code_invalid" } });
  });

  it("ends with the stop code when told to stop", async () => {
    interceptions.push(() => ({
      kind: "answer",
      status: 401,
      body: JSON.stringify({ error: { code: "session_replaced", stop: true } }),
    }));

    const ran = await enrolWith("nobody.0000");

    expect(ran.exit).toBe(EXIT.stop);
    expect(ran.stderr).toContain("this session must stop (session_replaced)");
  });

  it("ends with the fault code after a fault, having tried three times with the same command id", async () => {
    interceptions.push(() => ({ kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) }));

    const ran = await enrolWith("nobody.0000");

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toBe(
      "politburo: the server failed: the server answered 500 fault. Running the command again is safe.\n",
    );
    expect(ran.waits).toEqual([1_000, 3_000]);
    const ids = server.seen.map((seen) => JSON.parse(seen.body).commandId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
  });

  it("ends with the fault code, keeping nothing, for an answer that names no topology or a position that is not an id", async () => {
    const answer = {
      position: "lead-1",
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      charters: [],
      token: "lead-1.1.0000",
      mailboxToken: { text: "lead-1.1.10000.0000", validUntil: 1 },
      mail: { notices: [], next: 0, more: false },
    };
    const charter = {
      topology: "build",
      version: 1,
      team: "payments",
      role: "lead",
      directedBy: [],
      messagedOnlyBy: [],
      mayDirect: [],
      mayMessage: [],
      mayReadThreadsOf: [],
      directedByPeople: [],
      messagedOnlyByPeople: [],
      mayDirectPeople: [],
      mayMessagePeople: [],
      text: "A charter.",
    };
    for (const result of [answer, { ...answer, charters: [charter], position: "../../escape" }]) {
      interceptions.splice(0, interceptions.length, () => ({
        kind: "answer",
        status: 200,
        body: JSON.stringify({ result }),
      }));

      const ran = await enrolWith("nobody.0000");

      expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
      expect(ran.stderr).toContain("names no topology or position this CLI can keep");
    }
    // The report-in's command id alone, kept for a re-run: no session.
    expect(readdirSync(home)).toEqual(["report-in.json"]);
  });

  it("gives the same session back when run again with the same code after every answer was lost", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    interceptions.push(() => ({ kind: "lose" }));

    const lost = await enrolWith(code);

    expect(lost.exit).toBe(EXIT.fault);
    expect(() => statSync(join(home, "sessions", "acme", `${lead}.json`))).toThrow();
    interceptions.length = 0;

    const again = await enrolWith(code);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(stateOf("acme", lead).generation).toBe(1);
  });

  it("ends with the fault code when the state cannot be kept, and gives the same session back once it can", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    const blocked = join(home, "blocked");
    writeFileSync(blocked, "a file where the state folder should be");

    const failed = await cli(["enrol"], { env: { POLITBURO_HOME: blocked, POLITBURO_ENROLMENT_CODE: code } });

    expect([failed.exit, failed.stdout]).toEqual([EXIT.fault, ""]);
    expect(failed.stderr).toMatch(
      /^politburo: the session reported in, but its state could not be kept in .*\(EEXIST|ENOTDIR\)/,
    );

    const again = await enrolWith(code);

    expect(again.exit).toBe(EXIT.ok);
    expect(stateOf("acme", lead).generation).toBe(1);
  });

  it("is a usage error, rather than a silent wait, with no code and a terminal for standard input", async () => {
    const ran = await cli(["enrol"], { stdinIsTerminal: true });

    expect([ran.exit, ran.stdinRead, server.seen.length]).toEqual([EXIT.usage, false, 0]);
    expect(ran.stderr).toContain("No enrolment code");
  });

  it("ends with the fault code when the network fails", async () => {
    interceptions.push(() => ({ kind: "drop" }));

    const ran = await enrolWith("nobody.0000", "--json");

    expect(ran.exit).toBe(EXIT.fault);
    expect(JSON.parse(ran.stderr)).toEqual({ error: { code: "network", reason: expect.any(String) } });
  });

  it("enrols when a retry reaches the server after the first call was lost, with the same command id", async () => {
    const { positionOf, issue } = await workspaceWithTopology();
    const code = await issue("payments/lead");
    const before = server.seen.length;
    interceptions.push((_seen, count) => (count === before + 1 ? { kind: "drop" } : undefined));

    const ran = await enrolWith(code);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.waits).toEqual([1_000]);
    const calls = server.seen.slice(before).map((seen) => JSON.parse(seen.body));
    expect(calls).toEqual([calls[0], calls[0]]);
    expect(stateOf("acme", positionOf("payments/lead")).generation).toBe(1);
  });

  it("is a usage error for an unknown command, without repeating it", async () => {
    const ran = await cli(["secret-pasted-here"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).not.toContain("secret-pasted-here");
  });
});

// The search covers every byte every test above wrote to either stream. It
// first finds a position id, which is printed, so a search that finds
// nothing is not a search that could not find anything.
afterAll(() => {
  const everything = written.join("");
  expect(printedIds.size).toBeGreaterThan(0);
  for (const id of printedIds) expect(everything).toContain(id);
  expect(secrets.size).toBeGreaterThan(3);
  for (const secret of secrets) {
    expect(everything).not.toContain(secret);
    // No part of it either: every run of 16 characters of its authentication
    // code, the secret part of a code or token, 64 bits each.
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
});

/** Enrol's and join's output without the binding claim's line, which they print first, once it is checked to be there. */
function withoutClaim(stdout: string): string {
  const [first, ...rest] = stdout.split("\n");
  expect(first).toMatch(
    /^Politburo: binding claim [0-9a-f]{32}, for the kit's tool-use hook: this position is bound to this session only once that hook has run after this command, and a harness runs the hooks of the folder the session runs in, not of the repository it works on\. `[^`]+ status --position [A-Za-z0-9_-]+` says whether it is bound to a session\.$/,
  );
  return rest.join("\n");
}
