import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  appliedTopologyAnswer,
  CHARTER_CHANGED,
  CHARTER_HEADER,
  DRAIN_ENDS_BY_HEADER,
  DRAIN_HEADER,
  DRAIN_LEFT_HEADER,
  DRAIN_READS,
  DRAIN_TOLD,
  issuedEnrolmentCodeAnswer,
} from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CALL_TIMEOUT_DEFAULT } from "../client/client.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { type Io, STARTER_GONE, STDERR_LOST } from "../io/io.ts";
import { type Machine, thisMachine } from "../machine/machine.ts";
import { SERVER_ANSWERING_LINE, serverFailingLine, TAKEN_OVER_LINE } from "../notice/notice.ts";
import { REFUSAL_SENTENCES, REPORT_IN_AGAIN } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";
import { LISTENER_GRACE_MS, LISTENER_REARM_MS } from "../state/kept-listener.ts";
import {
  BACKOFF_MAX,
  HELD_MIN,
  LISTEN_WAIT_DEFAULT,
  LISTEN_WAIT_MAX,
  LISTEN_WAIT_MIN,
  OUTAGE_AFTER_MS,
  OUTAGE_ASK_EVERY_MS,
} from "./listen.ts";

// `politburo listen` runs in-process against the core over real HTTP on the
// loopback, with the fake host behind it. The server holds a waiting receive
// as the fake host does, until a notice or a short limit, and serves other
// requests between the asks, so mail sent over HTTP while `listen` waits
// ends its hold. Time for `listen` comes from a clock the test moves, and its
// waits are recorded, not waited.

const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
/** The time the server's calls are served at, before a test moves it, and the time of the token report-in gave. */
const START = 10_000;
/** How long the server holds a waiting receive at most, in real time, when a test lets it hold. */
const HOLD_LIMIT = 2_000;
/** The lifetime of a mailbox token, as the core issues it. */
const HOUR = 3_600_000;

const written: string[] = [];
const secrets = new Set<string>();
const printedIds = new Set<string>();

let server: LoopbackServer;
let root: string;
let interceptions: ((seen: SeenRequest, count: number) => Interception | undefined)[];
/** The clock `listen` reads. */
let clock: number;
/** The clock the server serves at. */
let serverClock: number;
/** Whether a waiting receive is held, up to {@link HOLD_LIMIT}, or answered at once. */
let holding: boolean;
/** Told when a held receive has taken its hold. */
let onHeld: () => void;

/** Settles when the next held receive has taken its hold, so mail sent from then on ends it. */
function nextHold(): Promise<void> {
  return new Promise((resolve) => {
    onHeld = resolve;
  });
}

beforeEach(async () => {
  interceptions = [];
  clock = START;
  serverClock = START;
  holding = false;
  onHeld = () => {};
  server = await loopbackServer({
    intercept: (seen, count) => interceptions.map((intercept) => intercept(seen, count)).find(Boolean),
    hold: {
      limit: (longest) => (holding ? setTimeout(Math.min(longest, HOLD_LIMIT)) : Promise.resolve()),
      held: () => onHeld(),
    },
    now: () => serverClock,
  });
  root = mkdtempSync(join(tmpdir(), "politburo-listen-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

let ids = 0;
const nextId = (prefix: string): string => {
  ids += 1;
  return `${prefix}-${ids}`;
};

type Ran = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly waits: readonly number[];
};

type Given = {
  readonly env?: Readonly<Record<string, string>>;
  /** How the CLI was run, which the commands it names follow; plain `politburo` when absent. */
  readonly cli?: string;
  /** The interrupt; one that never aborts when absent. */
  readonly interrupt?: AbortController;
  /** Called at each wait, after it is recorded, with the waits so far. */
  readonly onSleep?: (waits: readonly number[]) => void;
  /** Called after each write to standard output. */
  readonly onStdout?: (stdout: string) => void;
  /** The lines `print` writes before standard output closes; it never closes when absent. */
  readonly printsBeforeClosing?: number;
  /** The machine the CLI runs on; this one when absent. */
  readonly machine?: Machine;
};

async function cli(home: string, argv: readonly string[], given: Given = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const waits: number[] = [];
  let prints = 0;
  const io: Io = {
    argv,
    env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: home, ...given.env },
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new Uint8Array()),
    stdout: (text) => {
      stdout += text;
      written.push(text);
      given.onStdout?.(stdout);
    },
    print: (text) => {
      if (given.printsBeforeClosing !== undefined && prints >= given.printsBeforeClosing) {
        return Promise.resolve({ unwritten: "EPIPE" });
      }
      prints += 1;
      io.stdout(text);
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: (milliseconds) => {
      waits.push(milliseconds);
      given.onSleep?.(waits);
      return Promise.resolve();
    },
    now: () => clock,
    interrupt: (given.interrupt ?? new AbortController()).signal,
    cli: given.cli ?? "politburo",
    machine: given.machine ?? thisMachine(),
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => nextId("command"),
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr, waits };
}

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

type Stored = {
  readonly sessionToken: string;
  readonly mailboxToken: { readonly text: string; readonly validUntil: number };
  readonly cursor: number;
  readonly generation: number;
};

/** The state in a file, its tokens noted for the search. */
function stateIn(file: string): Stored {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    typeof value !== "object" ||
    value === null ||
    !("sessionToken" in value) ||
    typeof value.sessionToken !== "string" ||
    !("cursor" in value) ||
    typeof value.cursor !== "number" ||
    !("generation" in value) ||
    typeof value.generation !== "number" ||
    !("mailboxToken" in value) ||
    typeof value.mailboxToken !== "object" ||
    value.mailboxToken === null ||
    !("text" in value.mailboxToken) ||
    typeof value.mailboxToken.text !== "string" ||
    !("validUntil" in value.mailboxToken) ||
    typeof value.mailboxToken.validUntil !== "number"
  ) {
    throw new Error("Not state");
  }
  secrets.add(value.sessionToken);
  secrets.add(value.mailboxToken.text);
  return {
    sessionToken: value.sessionToken,
    mailboxToken: { text: value.mailboxToken.text, validUntil: value.mailboxToken.validUntil },
    cursor: value.cursor,
    generation: value.generation,
  };
}

type Session = {
  readonly position: string;
  readonly home: string;
  readonly file: string;
  readonly as: (argv: readonly string[], given?: Given) => Promise<Ran>;
};

/** The team applied by Ada, with the lead and the worker enrolled by `politburo enrol`, each into a state folder of its own. */
async function team(): Promise<{ readonly lead: Session; readonly worker: Session; readonly enrol: typeof enrol }> {
  const world = server.world("acme");
  world.host.identity.signIn(ADA.person, "ada");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: nextId("apply"), topology: "build", baseVersion: 0, document: TEAM },
        ADA,
      ),
    ),
  );
  async function enrol(key: string, name: string): Promise<Session> {
    const position = applied.positions.find((each) => each.key === key)?.id ?? "";
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post("issue_enrolment_code", { commandId: nextId("issue"), topology: "build", position }, ADA),
      ),
    );
    secrets.add(issued.code);
    const home = join(root, name);
    const enrolled = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: issued.code } });
    expect(enrolled.exit).toBe(EXIT.ok);
    const file = join(home, "sessions", "acme", `${position}.json`);
    stateIn(file);
    printedIds.add(position);
    return { position, home, file, as: (argv, given) => cli(home, argv, given) };
  }
  return { lead: await enrol("payments/lead", "lead"), worker: await enrol("payments/worker", "worker"), enrol };
}

/** Sends a direct from `from` to `to` with `politburo send`, and gives the message id. */
async function send(from: Session, to: Session, body = "Ship the release notes."): Promise<string> {
  const ran = await from.as(["send", "--to", to.position, "--body", body]);
  expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  const message = ran.stdout.trimEnd();
  printedIds.add(message);
  return message;
}

/** The notice lines printed, each as its three parts. */
function lines(
  stdout: string,
): readonly { readonly delivery: string; readonly message: string; readonly cursor: number }[] {
  return stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [delivery = "", message = "", cursor = ""] = line.split(" ");
      printedIds.add(delivery);
      return { delivery, message, cursor: Number(cursor) };
    });
}

function callsTo(operation: string, from = 0): readonly SeenRequest[] {
  return server.seen.slice(from).filter((seen) => seen.path === `/w/acme/v1/${operation}`);
}

function bodyOf(seen: SeenRequest | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(seen?.body ?? "null");
  if (typeof value !== "object" || value === null) throw new Error("Not an object");
  return Object.fromEntries(Object.entries(value));
}

const answering =
  (operation: string, status: number, error: object, times = 1) =>
  (seen: SeenRequest): Interception | undefined => {
    if (!seen.path.endsWith(`/${operation}`) || times === 0) return undefined;
    times -= 1;
    return { kind: "answer", status, body: JSON.stringify({ error }) };
  };

/** The file a running listener keeps beside the session's state (#255). */
function listenerFileOf(session: { readonly home: string; readonly position: string }): string {
  return join(session.home, "sessions", "acme", `${session.position}.listener.json`);
}

/**
 * The listener's file as the hooks of cli-v0.7.0 read it, with a strict
 * schema, so a key added to the file makes it one that does not read there.
 */
const RELEASED_LISTENER_SCHEMA = z.strictObject({
  format: z.literal(1),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
  generation: z.int().min(1),
  id: z.string().min(1),
  until: z.int(),
  machine: z.string(),
  process: z.int().min(1),
  state: z.enum(["listening", "ended"]),
});

/** What that file holds, or undefined when there is none. */
function listenerIn(session: {
  readonly home: string;
  readonly position: string;
}): Record<string, unknown> | undefined {
  const file = listenerFileOf(session);
  if (!existsSync(file)) return undefined;
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof value !== "object" || value === null) throw new Error("Not an object");
  return Object.fromEntries(Object.entries(value));
}

/** The file that says a charter is due, beside the session's state. */
function dueFile(session: { readonly home: string; readonly position: string }): string {
  return join(session.home, "sessions", "acme", `${session.position}.charter-due.json`);
}

/** Answers each receive with no mail and the header that says the charter changed, while `telling` says so. */
function tellingWhile(telling: () => boolean): (seen: SeenRequest) => Interception | undefined {
  return (seen) =>
    seen.path.endsWith("/receive") && telling()
      ? {
          kind: "answer",
          status: 200,
          body: JSON.stringify({ result: { notices: [], next: 0 } }),
          headers: { [CHARTER_HEADER]: CHARTER_CHANGED },
        }
      : undefined;
}

/** Answers the first receive with no mail and the header that says the session's charter changed. */
function toldOnce(): (seen: SeenRequest) => Interception | undefined {
  let told = false;
  return (seen) => {
    if (!seen.path.endsWith("/receive") || told) return undefined;
    told = true;
    return {
      kind: "answer",
      status: 200,
      body: JSON.stringify({ result: { notices: [], next: 0 } }),
      headers: { [CHARTER_HEADER]: CHARTER_CHANGED },
    };
  };
}

/** Answers each receive with the header that tells a draining session to hand over, the third with a notice and the first two with none. */
function drainTold(
  notice: { readonly delivery: string; readonly message: string },
  limit: Readonly<Record<string, string>> = {},
): (seen: SeenRequest) => Interception | undefined {
  let answered = 0;
  return (seen) => {
    if (!seen.path.endsWith("/receive")) return undefined;
    answered += 1;
    const notices = answered === 3 ? [{ ...notice, cursor: 1 }] : [];
    return {
      kind: "answer",
      status: 200,
      body: JSON.stringify({ result: { notices, next: answered } }),
      headers: { [DRAIN_HEADER]: DRAIN_TOLD, ...limit },
    };
  };
}

/** The limit's two headers, as the server sends them for a drain that ends by `endsBy` with `left` to go. */
function limitHeaders(endsBy: string, left: string): Readonly<Record<string, string>> {
  return { [DRAIN_ENDS_BY_HEADER]: endsBy, [DRAIN_LEFT_HEADER]: left };
}

const DRAINING_PLAIN =
  "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop";

describe("listen", () => {
  it("asks to be told a drain, and prints the line that says to hand over once however often it is told (#257)", async () => {
    const { worker } = await team();
    const notice = { delivery: "delivery-1", message: "message-1" };
    interceptions.push(drainTold(notice));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    // The interception answers at once, so the two receives with no mail back off, as from a busy host.
    expect(
      heard.stderr
        .trimEnd()
        .split("\n")
        .map((line) => line.includes("answered at once with no mail")),
    ).toEqual([true, true]);
    expect(heard.stdout).toBe(
      "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n" +
        "delivery-1 message-1 1\n",
    );
    expect(callsTo("receive").map((each) => each.headers[DRAIN_HEADER])).toEqual([
      DRAIN_READS,
      DRAIN_READS,
      DRAIN_READS,
    ]);
  });

  it("says a drain in a JSON object of its own with --json (#257)", async () => {
    const { worker } = await team();
    interceptions.push(drainTold({ delivery: "delivery-1", message: "message-1" }));

    const heard = await worker.as(["listen", "--once", "--json"]);

    expect(heard.exit).toBe(EXIT.ok);
    // The interception answers at once, so the two receives with no mail back off, as from a busy host.
    expect(
      heard.stderr
        .trimEnd()
        .split("\n")
        .map((line) => line.includes('"not_held"')),
    ).toEqual([true, true]);
    expect(heard.stdout.split("\n")[0]).toBe(JSON.stringify({ draining: true }));
  });

  // The limit is printed as the server gave it: its time, and the time left by the server's clock, which a session
  // whose own clock is off would get wrong from the time alone. 2026-12-25T12:00:00Z is 1_798_200_000_000.
  for (const [left, said] of [
    ["0", "0s"],
    ["119999", "119s"],
    ["120000", "2m"],
    ["5400000", "90m"],
  ] as const) {
    it(`says by when the drain ends and how long is left, ${left} ms as ${said} (#362)`, async () => {
      const { worker } = await team();
      interceptions.push(drainTold({ delivery: "d-1", message: "m-1" }, limitHeaders("1798200000000", left)));

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.stdout.split("\n")[0]).toBe(
        DRAINING_PLAIN.replace("so hand over:", `so hand over by 2026-12-25T12:00:00.000Z, in ${said}:`),
      );
    });
  }

  it("gives the limit as numbers beside the drain with --json (#362)", async () => {
    const { worker } = await team();
    interceptions.push(drainTold({ delivery: "d-1", message: "m-1" }, limitHeaders("1798200000000", "5400000")));

    const heard = await worker.as(["listen", "--once", "--json"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout.split("\n")[0]).toBe(
      JSON.stringify({ draining: true, drainEndsBy: 1_798_200_000_000, drainLeft: 5_400_000 }),
    );
  });

  // A value that does not read drops the limit and keeps the drain, so a session is still told to hand over.
  for (const [what, headers] of [
    ["no time left", { [DRAIN_ENDS_BY_HEADER]: "1798200000000" }],
    ["no time it ends by", { [DRAIN_LEFT_HEADER]: "5400000" }],
    ["a negative time left", limitHeaders("1798200000000", "-1")],
    ["a leading zero", limitHeaders("01798200000000", "5400000")],
    ["a fraction", limitHeaders("1798200000000", "1.5")],
    ["a sign", limitHeaders("+1798200000000", "5400000")],
    ["a space", limitHeaders("1798200000000", "54 00")],
    ["an exponent", limitHeaders("1.7982e12", "5400000")],
    ["more than a number holds exactly", limitHeaders("9007199254740992", "5400000")],
    ["an empty value", limitHeaders("", "5400000")],
  ] as const) {
    it(`prints the drain without a limit for ${what} (#362)`, async () => {
      const { worker } = await team();
      interceptions.push(drainTold({ delivery: "d-1", message: "m-1" }, headers));

      const heard = await worker.as(["listen", "--once"]);
      expect([heard.exit, heard.stdout.split("\n")[0]]).toEqual([EXIT.ok, DRAINING_PLAIN]);
    });
  }

  it("reads the largest whole number a number holds exactly (#362)", async () => {
    const { worker } = await team();
    interceptions.push(
      drainTold({ delivery: "d-1", message: "m-1" }, limitHeaders("1798200000000", "9007199254740991")),
    );

    const heard = await worker.as(["listen", "--once", "--json"]);
    expect(JSON.parse(heard.stdout.split("\n")[0] ?? "")).toEqual({
      draining: true,
      drainEndsBy: 1_798_200_000_000,
      drainLeft: 9_007_199_254_740_991,
    });
  });

  it("says the limit of the answer that told the drain first, once a run (#362)", async () => {
    const { worker } = await team();
    let answered = 0;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      answered += 1;
      const notices = answered === 2 ? [{ delivery: "d-1", message: "m-1", cursor: 1 }] : [];
      return {
        kind: "answer",
        status: 200,
        body: JSON.stringify({ result: { notices, next: answered } }),
        headers: { [DRAIN_HEADER]: DRAIN_TOLD, ...limitHeaders("1798200000000", answered === 1 ? "600000" : "540000") },
      };
    });

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.stdout).toBe(
      `${DRAINING_PLAIN.replace("so hand over:", "so hand over by 2026-12-25T12:00:00.000Z, in 10m:")}\nd-1 m-1 1\n`,
    );
  });

  it("takes no other value of the header as a drain (#257)", async () => {
    const { worker } = await team();
    interceptions.push((seen) =>
      seen.path.endsWith("/receive")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({ result: { notices: [{ delivery: "d-1", message: "m-1", cursor: 1 }], next: 1 } }),
            headers: { [DRAIN_HEADER]: `${DRAIN_TOLD}-not` },
          }
        : undefined,
    );

    const heard = await worker.as(["listen", "--once"]);

    expect([heard.exit, heard.stdout]).toEqual([EXIT.ok, "d-1 m-1 1\n"]);
  });

  it("ends when standard output closes on the drain's line, keeping no cursor and receiving no more (#257)", async () => {
    const { worker } = await team();
    interceptions.push(drainTold({ delivery: "delivery-1", message: "message-1" }));

    const heard = await worker.as(["listen", "--once"], { printsBeforeClosing: 0 });

    expect([heard.exit, heard.stdout]).toEqual([EXIT.fault, ""]);
    // The drain's line is no notice, so the line says only what is true of all three kinds.
    expect(heard.stderr).toBe(
      "politburo: a line could not be written to standard output (EPIPE); no cursor was kept for it. Run listen again.\n",
    );
    expect(callsTo("receive")).toHaveLength(1);
    expect(stateIn(worker.file).cursor).toBe(0);
  });

  it("prints the drain's line before the charter told in the same answer, which a failed fetch cannot hold back (#257)", async () => {
    const { worker } = await team();
    let told = false;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive") || told) return undefined;
      told = true;
      return {
        kind: "answer",
        status: 200,
        body: JSON.stringify({ result: { notices: [], next: 0 } }),
        headers: { [CHARTER_HEADER]: CHARTER_CHANGED, [DRAIN_HEADER]: DRAIN_TOLD },
      };
    });
    interceptions.push(answering("fetch_charter", 500, { code: "fault" }, 1));

    const heard = await worker.as(["listen", "--once"]);

    // The fetch fails once, so the charter's line comes from the fetch asked again, which ends the run.
    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).toBe(
      "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n" +
        "charter changed: the charter at topology version 1 is kept; read it with the charter command\n",
    );
    expect(callsTo("receive")).toHaveLength(1);
  });

  it("says a drain the charter's fetch told when a charter already due cannot be kept, which ends every run before a receive (#257)", async () => {
    const { worker } = await team();
    const charterFile = join(worker.home, "sessions", "acme", `${worker.position}.charter.json`);
    interceptions.push(toldOnce());
    let blocked = false;
    interceptions.push((seen) => {
      // A folder in the charter file's place, left there for every later run.
      if (seen.path.endsWith("/fetch_charter") && !blocked) {
        blocked = true;
        rmSync(charterFile);
        mkdirSync(join(charterFile, "in-the-way"), { recursive: true });
      }
      return undefined;
    });
    const first = await worker.as(["listen", "--once"]);
    expect([first.exit, existsSync(dueFile(worker))]).toEqual([EXIT.fault, true]);
    // The server's own handover of the charter, answered with the header a draining position's calls carry.
    const handedOver = await server
      .world("acme")
      .post(
        "fetch_charter",
        { commandId: nextId("fetch") },
        { authorization: `Bearer ${stateIn(worker.file).sessionToken}` },
      );
    expect(handedOver.status).toBe(200);
    interceptions.push((seen) =>
      seen.path.endsWith("/fetch_charter")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify(handedOver.body),
            headers: { [DRAIN_HEADER]: DRAIN_TOLD },
          }
        : undefined,
    );

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(heard.stdout).toBe(
      "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n" +
        "charter changed: the charter at topology version 1 was fetched but not kept, and mail waits until it is; fetch and read it with the fetch-charter command\n",
    );
    // The first run's receive, which told the charter; the second fetched it before any.
    expect(callsTo("receive")).toHaveLength(1);
  });

  /**
   * Answers the session's next fetch of its charter with the server's own answer and the header a draining
   * position's calls carry, and the limit's headers `limit` gives, running `during` first.
   */
  async function fetchTellsDrain(
    worker: { readonly file: string },
    during: () => void = () => {},
    limit: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    const handedOver = await server
      .world("acme")
      .post(
        "fetch_charter",
        { commandId: nextId("fetch") },
        { authorization: `Bearer ${stateIn(worker.file).sessionToken}` },
      );
    expect(handedOver.status).toBe(200);
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/fetch_charter")) return undefined;
      during();
      return {
        kind: "answer",
        status: 200,
        body: JSON.stringify(handedOver.body),
        headers: { [DRAIN_HEADER]: DRAIN_TOLD, ...limit },
      };
    });
  }

  it("says a drain the charter's fetch told, before the charter it kept (#258)", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    await fetchTellsDrain(worker);

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).toBe(
      "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n" +
        "charter changed: the charter at topology version 1 is kept; read it with the charter command\n",
    );
  });

  it("says the limit a drain the charter's fetch told gave (#362)", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    await fetchTellsDrain(worker, () => {}, limitHeaders("1798200000000", "600000"));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout.split("\n")[0]).toBe(
      DRAINING_PLAIN.replace("so hand over:", "so hand over by 2026-12-25T12:00:00.000Z, in 10m:"),
    );
  });

  it("says a drain the charter's fetch told when the session's state no longer reads (#258)", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    await fetchTellsDrain(worker, () => rmSync(worker.file));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(
      heard.stdout.startsWith(
        "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n",
      ),
    ).toBe(true);
    expect(heard.stdout.split("\n").filter((line) => line !== "")).toHaveLength(2);
  });

  it("ends when standard output closes on a drain the charter's fetch told, printing no charter's line (#258)", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    await fetchTellsDrain(worker);

    const heard = await worker.as(["listen", "--once"], { printsBeforeClosing: 0 });

    expect([heard.exit, heard.stdout]).toEqual([EXIT.fault, ""]);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("says once that standard output closed on a drain the charter's fetch told (#258)", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    await fetchTellsDrain(worker);

    const heard = await worker.as(["listen", "--once", "--json"], { printsBeforeClosing: 0 });

    expect([heard.exit, heard.stdout, heard.stderr]).toEqual([
      EXIT.fault,
      "",
      '{"error":{"code":"output_closed","reason":"EPIPE"}}\n',
    ]);
  });

  /** A later charter of this session, written beside its state while the server hands the fetched one over. */
  function laterCharter(worker: { readonly home: string; readonly position: string }): {
    readonly file: string;
    readonly text: string;
  } {
    const file = join(worker.home, "sessions", "acme", `${worker.position}.charter.json`);
    const text = JSON.stringify({
      ...JSON.parse(readFileSync(file, "utf8")),
      charters: [{ topology: "build", version: 2, text: "The later charter." }],
    });
    return { file, text };
  }

  it("says a drain the charter's fetch told before a later charter already kept that stands (#258)", async () => {
    const { worker } = await team();
    const later = laterCharter(worker);
    interceptions.push(toldOnce());
    await fetchTellsDrain(worker, () => writeFileSync(later.file, later.text));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).toBe(
      "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n" +
        "charter changed: the charter at topology version 2 is kept; read it with the charter command\n",
    );
    expect(readFileSync(later.file, "utf8")).toBe(later.text);
  });

  it("says a drain the charter's fetch told before a later charter that stands when the state no longer reads (#258)", async () => {
    const { worker } = await team();
    const later = laterCharter(worker);
    interceptions.push(toldOnce());
    await fetchTellsDrain(worker, () => {
      writeFileSync(later.file, later.text);
      unlinkSync(worker.file);
    });

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(heard.stdout).toBe(
      "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n" +
        `charter changed: a later charter, at topology version 2, is already kept and stands, but this session's state can no longer be read, and mail waits until it reports in again; ${REPORT_IN_AGAIN}, then read the charter with the charter command\n`,
    );
  });

  it("prints a line for a notice as mail arrives, with a held receive and the mailbox token", async () => {
    const { lead, worker } = await team();
    holding = true;
    const token = stateIn(worker.file).mailboxToken.text;

    const held = nextHold();

    const started = Date.now();
    const [heard, message] = await Promise.all([
      worker.as(["listen", "--once"]),
      // Sent once the receive is held: the server serves it between the asks, and its notice ends the hold.
      held.then(() => send(lead, worker)),
    ]);

    expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
    expect(Date.now() - started).toBeLessThan(HOLD_LIMIT);
    const [notice, ...others] = lines(heard.stdout);
    expect(others).toEqual([]);
    expect(notice).toMatchObject({ message });
    expect(heard.stdout).toBe(`${notice?.delivery} ${message} ${notice?.cursor}\n`);
    const receives = callsTo("receive");
    expect(receives).toHaveLength(1);
    expect(receives[0]?.headers.authorization).toBe(`Bearer ${token}`);
    expect(bodyOf(receives[0])).toEqual({ topology: "build", after: 0, wait: LISTEN_WAIT_DEFAULT });
    expect(callsTo("issue_mailbox_token")).toEqual([]);
    expect(stateIn(worker.file).cursor).toBe(notice?.cursor);
  });

  it("prints the same notice from each of two listeners of one home held at once, which is why a compaction is told its listener is armed (#348)", async () => {
    const { lead, worker } = await team();
    holding = true;
    let holds = 0;
    const bothHeld = new Promise<void>((resolve) => {
      onHeld = () => {
        holds += 1;
        if (holds === 2) resolve();
      };
    });

    const [first, second, message] = await Promise.all([
      worker.as(["listen", "--once"]),
      worker.as(["listen", "--once"]),
      bothHeld.then(() => send(lead, worker)),
    ]);

    expect([first.exit, first.stderr, second.exit, second.stderr]).toEqual([EXIT.ok, "", EXIT.ok, ""]);
    expect(lines(first.stdout).map((line) => line.message)).toEqual([message]);
    expect(lines(second.stdout).map((line) => line.message)).toEqual([message]);
    expect(first.stdout).toBe(second.stdout);
  });

  it("resumes from its cursor: what it printed is not printed again, and what came while it was stopped is", async () => {
    const { lead, worker } = await team();
    const first = await send(lead, worker, "One.");
    const heardFirst = await worker.as(["listen", "--once"]);
    // Acked, so the run that resumes does not print it again as mail this session has not acked (#523).
    expect((await worker.as(["ack", lines(heardFirst.stdout)[0]?.delivery ?? ""])).exit).toBe(EXIT.ok);
    const second = await send(lead, worker, "Two.");
    const third = await send(lead, worker, "Three.");

    const heardAgain = await worker.as(["listen", "--once"]);

    expect(lines(heardFirst.stdout).map((line) => line.message)).toEqual([first]);
    expect(heardAgain.exit).toBe(EXIT.ok);
    const again = lines(heardAgain.stdout);
    expect(again.map((line) => line.message)).toEqual([second, third]);
    expect(bodyOf(callsTo("receive").at(-1))).toMatchObject({ after: lines(heardFirst.stdout)[0]?.cursor });
    expect(stateIn(worker.file).cursor).toBe(again.at(-1)?.cursor);
  });

  it("keeps the cursor after each line it prints, before the next", async () => {
    const { lead, worker } = await team();
    await send(lead, worker, "One.");
    await send(lead, worker, "Two.");
    const cursors: number[] = [];

    const heard = await worker.as(["listen", "--once"], {
      onStdout: () => cursors.push(stateIn(worker.file).cursor),
    });

    // Read as each line is written: the line before it has its cursor kept, and this one not yet.
    const printed = lines(heard.stdout);
    expect(cursors).toEqual([0, printed[0]?.cursor]);
    expect(stateIn(worker.file).cursor).toBe(printed[1]?.cursor);
  });

  it("keeps no cursor for a notice standard output did not take, and ends with the fault code", async () => {
    const { lead, worker } = await team();
    await send(lead, worker, "One.");
    await send(lead, worker, "Two.");

    const heard = await worker.as(["listen", "--json"], { printsBeforeClosing: 1 });

    expect(heard.exit).toBe(EXIT.fault);
    expect(JSON.parse(heard.stderr)).toEqual({ error: { code: "output_closed", reason: "EPIPE" } });
    expect(stateIn(worker.file).cursor).toBe(JSON.parse(heard.stdout).cursor);
  });

  it("fetches and keeps the charter the server says changed, and prints a line that says so", async () => {
    const { worker } = await team();
    const charterFile = join(worker.home, "sessions", "acme", `${worker.position}.charter.json`);
    unlinkSync(charterFile);
    interceptions.push(toldOnce());

    const heard = await worker.as(["listen", "--once"]);

    expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
    expect(heard.stdout).toBe(
      "charter changed: the charter at topology version 1 is kept; read it with the charter command\n",
    );
    expect(callsTo("fetch_charter")).toHaveLength(1);
    expect(JSON.parse(readFileSync(charterFile, "utf8"))).toMatchObject({
      charters: [{ topology: "build", version: 1, text: expect.stringContaining("Take direction only from") }],
    });
  });

  it("says the charter changed in a JSON object of its own with --json", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());

    const heard = await worker.as(["listen", "--once", "--json"]);

    expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(heard.stdout)).toEqual({
      charter: { changed: true, version: 1, kept: true, printed: "fetched", state: "read" },
    });
  });

  it("fetches no charter when the server does not say it changed", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).not.toContain("charter changed");
    expect(callsTo("fetch_charter")).toEqual([]);
  });

  it("prints the charter line before the notices of the same answer, so its mail is read under it", async () => {
    const { worker } = await team();
    interceptions.push((seen) =>
      seen.path.endsWith("/receive")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: { notices: [{ delivery: "d-told", message: "m-told", cursor: 7 }], next: 7 },
            }),
            headers: { [CHARTER_HEADER]: CHARTER_CHANGED },
          }
        : undefined,
    );

    const heard = await worker.as(["listen", "--once"]);

    expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
    expect(heard.stdout).toBe(
      "charter changed: the charter at topology version 1 is kept; read it with the charter command\nd-told m-told 7\n",
    );
    expect(stateIn(worker.file).cursor).toBe(7);
  });

  it("asks again at once after an answer that told it, without the wait for a host that did not hold", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    const interrupt = new AbortController();
    let receivesBeforeSleep = 0;

    // The clock does not move, so every answer came at once: the first told, the second is an empty one that did not hold.
    const heard = await worker.as(["listen"], {
      interrupt,
      onSleep: () => {
        receivesBeforeSleep = callsTo("receive").length;
        interrupt.abort();
      },
    });

    expect(heard.exit).toBe(EXIT.ok);
    expect(receivesBeforeSleep).toBe(2);
    expect(heard.stderr.split("\n").filter((line) => line.includes("answered at once"))).toHaveLength(1);
  });

  it("stops at the first interrupt while waiting for a charter writer and leaves the fetch due", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    const claim = join(worker.home, "sessions", "acme", `${worker.position}.charter.json.claim`);
    writeFileSync(claim, "1\n");
    const interrupt = new AbortController();
    const heard = await worker.as(["listen", "--once"], {
      interrupt,
      onSleep: (waits) => {
        if (waits.length > 1) throw new Error("Waited again after an interrupt");
        interrupt.abort();
      },
    });
    expect(interrupt.signal.aborted).toBe(true);
    expect([heard.exit, heard.stdout, heard.stderr]).toEqual([EXIT.ok, "", ""]);
    expect(existsSync(dueFile(worker))).toBe(true);
    expect(existsSync(claim)).toBe(true);
  });

  it("tells a replaced session to stop even when interrupted while waiting for a charter writer", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    const { file, text } = laterCharter(worker);
    writeFileSync(`${file}.claim`, "1\n");
    const interrupt = new AbortController();
    const heard = await worker.as(["listen", "--once"], {
      interrupt,
      onSleep: () => {
        writeFileSync(file, JSON.stringify({ ...JSON.parse(text), generation: 2 }));
        interrupt.abort();
      },
    });
    expect(heard.exit).toBe(EXIT.stop);
    expect(heard.stderr).toContain("a later session's charter is kept");
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("reports a charter writer still holding the claim when the wait ends without an interrupt", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    const { file } = laterCharter(worker);
    writeFileSync(`${file}.claim`, "1\n");
    const heard = await worker.as(["listen", "--once"], {
      onSleep: () => {
        clock += 3000;
      },
    });
    expect(heard.exit).toBe(EXIT.fault);
    expect(heard.stdout).toContain("fetched but not kept");
    expect(heard.stderr).toContain("Wait for it to finish");
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("says the charter was fetched but not kept when its file cannot be written, and leaves it due", async () => {
    const { worker } = await team();
    const charterFile = join(worker.home, "sessions", "acme", `${worker.position}.charter.json`);
    interceptions.push(toldOnce());
    interceptions.push((seen) => {
      // A folder in the charter file's place, as a full or refused folder would leave it, while the server answers.
      if (seen.path.endsWith("/fetch_charter")) {
        rmSync(charterFile);
        mkdirSync(join(charterFile, "in-the-way"), { recursive: true });
      }
      return undefined;
    });

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(heard.stdout).toBe(
      "charter changed: the charter at topology version 1 was fetched but not kept, and mail waits until it is; fetch and read it with the fetch-charter command\n",
    );
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("stops, as its own check of the state does, when a later session's state replaced this one's while the charter was fetched", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    interceptions.push((seen) => {
      if (seen.path.endsWith("/fetch_charter")) {
        writeFileSync(worker.file, JSON.stringify({ ...JSON.parse(readFileSync(worker.file, "utf8")), generation: 2 }));
      }
      return undefined;
    });

    const heard = await worker.as(["listen", "--once"]);

    // A passing fault would have the agent arm the listener again, as the replaced session (#250).
    expect([heard.exit, heard.stdout]).toEqual([EXIT.stop, ""]);
    expect(heard.stderr).toContain(`a later session holds position ${worker.position}`);
  });

  it("says to report in again before reading the charter when the state went while it was fetched, and leaves it due", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    interceptions.push((seen) => {
      // The state is taken away while the server hands the charter over.
      if (seen.path.endsWith("/fetch_charter")) unlinkSync(worker.file);
      return undefined;
    });

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    // fetch-charter cannot run without the state, so the line does not send the session to it (#250).
    expect(heard.stdout).toBe(
      `charter changed: the charter at topology version 1 was fetched but not kept, since this session's state can no longer be read, and mail waits until it reports in again; ${REPORT_IN_AGAIN}, then read the charter with the charter command\n`,
    );
    expect((await worker.as(["fetch-charter"])).exit).toBe(EXIT.usage);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("says a later charter already kept stands when the state went after an enrol kept it, and leaves it due", async () => {
    const { worker } = await team();
    const charterFile = join(worker.home, "sessions", "acme", `${worker.position}.charter.json`);
    const later = JSON.stringify({
      ...JSON.parse(readFileSync(charterFile, "utf8")),
      charters: [{ topology: "build", version: 2, text: "The later charter." }],
    });
    interceptions.push(toldOnce());
    interceptions.push((seen) => {
      // A later enrol keeps its charter, and the state goes, while the server hands this one over.
      if (seen.path.endsWith("/fetch_charter")) {
        writeFileSync(charterFile, later);
        unlinkSync(worker.file);
      }
      return undefined;
    });

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    // Of the later charter, at its own version, and not a line that says to fetch it, which would replace it.
    expect(heard.stdout).toBe(
      `charter changed: a later charter, at topology version 2, is already kept and stands, but this session's state can no longer be read, and mail waits until it reports in again; ${REPORT_IN_AGAIN}, then read the charter with the charter command\n`,
    );
    // The charter command needs the state, so the line says to report in first (#250).
    expect((await worker.as(["charter"])).exit).toBe(EXIT.usage);
    expect(readFileSync(charterFile, "utf8")).toBe(later);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("says with --json that a later charter standing is kept and is the one it is about", async () => {
    const { worker } = await team();
    const charterFile = join(worker.home, "sessions", "acme", `${worker.position}.charter.json`);
    const later = JSON.stringify({
      ...JSON.parse(readFileSync(charterFile, "utf8")),
      charters: [{ topology: "build", version: 2, text: "The later charter." }],
    });
    interceptions.push(toldOnce());
    interceptions.push((seen) => {
      if (seen.path.endsWith("/fetch_charter")) {
        writeFileSync(charterFile, later);
        unlinkSync(worker.file);
      }
      return undefined;
    });

    const heard = await worker.as(["listen", "--once", "--json"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(JSON.parse(heard.stdout)).toEqual({
      charter: { changed: true, version: 2, kept: true, printed: "standing", state: "unread" },
    });
  });

  it("says with --json that a charter fetched and not kept is not kept", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    interceptions.push((seen) => {
      if (seen.path.endsWith("/fetch_charter")) unlinkSync(worker.file);
      return undefined;
    });

    const heard = await worker.as(["listen", "--once", "--json"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(JSON.parse(heard.stdout)).toEqual({
      charter: { changed: true, version: 1, kept: false, printed: "fetched", state: "unread" },
    });
  });

  it("fetches a charter left due by an earlier run before it receives, and then it is no longer due", async () => {
    const { worker } = await team();
    writeFileSync(dueFile(worker), "{}\n");

    const heard = await worker.as(["listen", "--once"]);

    expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
    expect(heard.stdout).toBe(
      "charter changed: the charter at topology version 1 is kept; read it with the charter command\n",
    );
    expect(callsTo("fetch_charter")).toHaveLength(1);
    expect(callsTo("receive")).toEqual([]);
    expect(existsSync(dueFile(worker))).toBe(false);
  });

  it("backs off from a charter fetch that fails in passing, as from a receive, and tells the charter once kept", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());
    interceptions.push(answering("fetch_charter", 500, { code: "fault" }, 2));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).toBe(
      "charter changed: the charter at topology version 1 is kept; read it with the charter command\n",
    );
    expect(heard.waits).toEqual([1_000, 2_000]);
    expect(callsTo("fetch_charter")).toHaveLength(3);
    expect(existsSync(dueFile(worker))).toBe(false);
  });

  it("backs off from a charter left due that it cannot fetch for now, instead of ending", async () => {
    const { worker } = await team();
    writeFileSync(dueFile(worker), "{}\n");
    // More failures than a command's own retries would outlast.
    interceptions.push(answering("fetch_charter", 500, { code: "fault" }, 3));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).toBe(
      "charter changed: the charter at topology version 1 is kept; read it with the charter command\n",
    );
    expect(heard.waits).toEqual([1_000, 2_000, 4_000]);
    expect(callsTo("fetch_charter")).toHaveLength(4);
    expect(callsTo("receive")).toEqual([]);
  });

  it("receives between two fetches of a due charter once their backoff has reached its cap, leaving it due", async () => {
    const { lead, worker } = await team();
    const message = await send(lead, worker);
    writeFileSync(dueFile(worker), "{}\n");
    interceptions.push(answering("fetch_charter", 500, { code: "fault" }, 100));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).toContain(message);
    expect(heard.waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, BACKOFF_MAX]);
    expect(callsTo("fetch_charter")).toHaveLength(7);
    expect(callsTo("receive")).toHaveLength(1);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("prints the notices of an answer that told it once its fetches have reached the cap", async () => {
    const { worker } = await team();
    // Every receive tells, as a server does until the charter is fetched.
    interceptions.push((seen) =>
      seen.path.endsWith("/receive")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: { notices: [{ delivery: "d-told", message: "m-told", cursor: 7 }], next: 7 },
            }),
            headers: { [CHARTER_HEADER]: CHARTER_CHANGED },
          }
        : undefined,
    );
    interceptions.push(answering("fetch_charter", 500, { code: "fault" }, 100));

    const heard = await worker.as(["listen", "--once"]);

    expect([heard.exit, heard.stdout]).toEqual([EXIT.ok, "d-told m-told 7\n"]);
    expect(callsTo("fetch_charter")).toHaveLength(8);
    expect(callsTo("receive")).toHaveLength(2);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("keeps to the cap's pace over ten minutes while every receive tells and every fetch fails", async () => {
    const { worker } = await team();
    interceptions.push(tellingWhile(() => true));
    interceptions.push(answering("fetch_charter", 500, { code: "fault" }, Number.POSITIVE_INFINITY));
    const interrupt = new AbortController();
    const tenMinutes = 600_000;

    // The test's clock is the sum of the waits, since nothing else moves it.
    const heard = await worker.as(["listen"], {
      interrupt,
      onSleep: (waits) => {
        // A wait of a second each time, as before the counter was the charter's own, reaches it after some 600.
        if (waits.reduce((sum, wait) => sum + wait, 0) >= tenMinutes || waits.length > 1_000) interrupt.abort();
      },
    });

    expect(heard.exit).toBe(EXIT.ok);
    // The ramp, 1 s doubling to 60 s, takes seven fetches and one receive;
    // after it, at most one fetch and one receive come in each 60 s.
    const atTheCap = Math.ceil(tenMinutes / BACKOFF_MAX);
    expect(callsTo("fetch_charter").length).toBeLessThanOrEqual(7 + atTheCap);
    expect(callsTo("receive").length).toBeLessThanOrEqual(1 + atTheCap);
    expect(heard.waits.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThanOrEqual(tenMinutes);
    expect(heard.waits.slice(6).every((wait) => wait === BACKOFF_MAX)).toBe(true);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("goes back to the first wait once a fetch at the cap's pace succeeds", async () => {
    const { worker } = await team();
    let failing = 9;
    let fetched = false;
    interceptions.push(tellingWhile(() => !fetched));
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/fetch_charter")) return undefined;
      if (failing === 0) {
        fetched = true;
        return undefined;
      }
      failing -= 1;
      return { kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) };
    });
    const interrupt = new AbortController();

    const heard = await worker.as(["listen"], {
      interrupt,
      onSleep: (waits) => {
        if (fetched || waits.length > 20) interrupt.abort();
      },
    });

    expect(heard.exit).toBe(EXIT.ok);
    // Nine fetches fail, the last three at the cap with a told receive
    // between; the tenth succeeds, and the next receive, which answers at
    // once with no mail, waits a second, as a first failure does.
    expect(heard.waits).toEqual([
      1_000,
      2_000,
      4_000,
      8_000,
      16_000,
      32_000,
      BACKOFF_MAX,
      BACKOFF_MAX,
      BACKOFF_MAX,
      1_000,
    ]);
    expect(callsTo("fetch_charter")).toHaveLength(10);
    expect(callsTo("receive")).toHaveLength(5);
    expect(heard.stdout).toBe(
      "charter changed: the charter at topology version 1 is kept; read it with the charter command\n",
    );
    expect(existsSync(dueFile(worker))).toBe(false);
  });

  it("ends cleanly on an interrupt during a charter's fetch, asking no more and leaving it due", async () => {
    const { worker } = await team();
    writeFileSync(dueFile(worker), "{}\n");
    const interrupt = new AbortController();
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/fetch_charter")) return undefined;
      interrupt.abort();
      return { kind: "drop" };
    });

    const heard = await worker.as(["listen"], { interrupt });

    expect([heard.exit, heard.stdout, heard.stderr]).toEqual([EXIT.ok, "", ""]);
    expect(heard.waits).toEqual([]);
    expect(callsTo("fetch_charter")).toHaveLength(1);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("leaves the charter due when standard output closed before its line was written", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());

    const heard = await worker.as(["listen", "--once"], { printsBeforeClosing: 0 });

    expect([heard.exit, heard.stdout]).toEqual([EXIT.fault, ""]);
    expect(callsTo("fetch_charter")).toHaveLength(1);
    expect(existsSync(dueFile(worker))).toBe(true);
  });

  it("reads a due file the file system will not say is there as none due, and receives", async () => {
    const { lead, worker } = await team();
    const message = await send(lead, worker);
    // A link to itself, which the file system refuses to follow.
    symlinkSync(dueFile(worker), dueFile(worker));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout).toContain(message);
    expect(callsTo("fetch_charter")).toEqual([]);
  });

  it("leaves no charter due once it has fetched and kept one", async () => {
    const { worker } = await team();
    interceptions.push(toldOnce());

    await worker.as(["listen", "--once"]);

    expect(existsSync(dueFile(worker))).toBe(false);
  });

  it("prints one JSON object a line with --json", async () => {
    const { lead, worker } = await team();
    const message = await send(lead, worker);

    const heard = await worker.as(["listen", "--once", "--json"]);

    expect(heard.exit).toBe(EXIT.ok);
    expect(JSON.parse(heard.stdout)).toEqual({
      delivery: expect.any(String),
      message,
      cursor: expect.any(Number),
    });
  });

  it("shows the control characters in a notice instead of passing them to the terminal", async () => {
    const { worker } = await team();
    const notice = { delivery: "d-\u001b[2J", message: "m-\u009b1m\u007f", cursor: 7 };
    interceptions.push((seen) =>
      seen.path.endsWith("/receive")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: { notices: [notice], next: 7 } }) }
        : undefined,
    );

    const heard = await worker.as(["listen", "--once"]);
    const json = await worker.as(["listen", "--once", "--json"]);

    expect(heard.stdout).toBe("d-\\x1b[2J m-\\u009b1m\\x7f 7\n");
    expect(json.stdout).toBe('{"delivery":"d-\\u001b[2J","message":"m-\\u009b1m\\u007f","cursor":7}\n');
    expect(JSON.parse(json.stdout)).toEqual(notice);
  });

  it("ends cleanly on an interrupt during a held receive, with the cursor kept", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    holding = true;
    const interrupt = new AbortController();
    let printedAt = 0;
    // Interrupted once the receive after the notice is held.
    void nextHold().then(() => interrupt.abort());

    const started = Date.now();
    const heard = await worker.as(["listen"], {
      interrupt,
      onStdout: () => {
        printedAt = server.seen.length;
      },
    });

    expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
    expect(Date.now() - started).toBeLessThan(HOLD_LIMIT);
    expect(callsTo("receive", printedAt)).toHaveLength(1);
    expect(stateIn(worker.file).cursor).toBe(lines(heard.stdout)[0]?.cursor);
  });

  it("ends cleanly on an interrupt while it waits after a failure", async () => {
    const { worker } = await team();
    interceptions.push(() => ({ kind: "drop" }));
    const interrupt = new AbortController();

    const heard = await worker.as(["listen"], { interrupt, onSleep: () => interrupt.abort() });

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.waits).toEqual([1_000]);
    expect(callsTo("receive")).toHaveLength(1);
  });

  describe("the wait it asks for", () => {
    it("is --wait, else POLITBURO_LISTEN_WAIT, else the default, from the least to the most", async () => {
      const { lead, worker } = await team();
      const asked = async (argv: readonly string[], env: Readonly<Record<string, string>> = {}) => {
        await send(lead, worker);
        const heard = await worker.as(["listen", "--once", ...argv], { env });
        expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
        // Acked, so the next run receives rather than printing it again (#523).
        expect((await worker.as(["ack", lines(heard.stdout)[0]?.delivery ?? ""])).exit).toBe(EXIT.ok);
        return bodyOf(callsTo("receive").at(-1)).wait;
      };

      expect(await asked([])).toBe(LISTEN_WAIT_DEFAULT);
      expect(await asked(["--wait", `${LISTEN_WAIT_MIN}`])).toBe(1_000);
      expect(await asked(["--wait", `${LISTEN_WAIT_MAX}`])).toBe(300_000);
      expect(await asked([], { POLITBURO_LISTEN_WAIT: "2000" })).toBe(2_000);
      expect(await asked(["--wait", "3000"], { POLITBURO_LISTEN_WAIT: "2000" })).toBe(3_000);
    });

    it("is a usage error past either bound, or when it is not whole milliseconds", async () => {
      const { worker } = await team();
      const before = server.seen.length;
      for (const [argv, env] of [
        [["--wait", "999"], {}],
        [["--wait", "300001"], {}],
        [["--wait", "1e4"], {}],
        [["--wait=-1000"], {}],
        [["--wait", "1000.5"], {}],
        [["--wait", ""], {}],
        [[], { POLITBURO_LISTEN_WAIT: "soon" }],
      ] as const) {
        const heard = await worker.as(["listen", ...argv], { env });
        expect([heard.exit, heard.stderr]).toEqual([
          EXIT.usage,
          "politburo: The wait is whole milliseconds from 1000 to 300000, given by --wait or POLITBURO_LISTEN_WAIT.\n",
        ]);
      }
      expect(server.seen.length).toBe(before);
    });
  });

  describe("its mailbox token", () => {
    it("is renewed with the session token once it would run out before a hold of the whole wait, and kept", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const before = stateIn(worker.file);
      // The token runs out one millisecond short of a whole hold.
      clock = before.mailboxToken.validUntil - LISTEN_WAIT_DEFAULT + 1;
      serverClock = clock;

      const heard = await worker.as(["listen", "--once"]);

      expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
      const [issue] = callsTo("issue_mailbox_token");
      expect(issue?.headers.authorization).toBe(`Bearer ${before.sessionToken}`);
      expect(bodyOf(issue)).toEqual({});
      const after = stateIn(worker.file);
      expect(after.mailboxToken.validUntil).toBe(serverClock + HOUR);
      expect(after.mailboxToken.text).not.toBe(before.mailboxToken.text);
      expect(after.sessionToken).toBe(before.sessionToken);
      expect(callsTo("receive").at(-1)?.headers.authorization).toBe(`Bearer ${after.mailboxToken.text}`);
      expect(lines(heard.stdout)).toHaveLength(1);
    });

    it("is kept as it is while a hold of the whole wait ends by the time it runs out", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const before = stateIn(worker.file);
      clock = before.mailboxToken.validUntil - LISTEN_WAIT_DEFAULT;

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(callsTo("issue_mailbox_token")).toEqual([]);
      expect(callsTo("receive").at(-1)?.headers.authorization).toBe(`Bearer ${before.mailboxToken.text}`);
      expect(stateIn(worker.file).mailboxToken).toEqual(before.mailboxToken);
    });

    it("is renewed when the server refuses it, whatever the clock says", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      serverClock = START + 60_000;
      interceptions.push(answering("receive", 401, { code: "mailbox_token_invalid" }));

      const heard = await worker.as(["listen", "--once"]);

      expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
      expect(callsTo("issue_mailbox_token")).toHaveLength(1);
      expect(callsTo("receive")).toHaveLength(2);
      expect(stateIn(worker.file).mailboxToken.validUntil).toBe(serverClock + HOUR);
      expect(lines(heard.stdout)).toHaveLength(1);
    });

    it("is renewed again when the server refuses it after a failure, since a token may run out during one", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      clock = stateIn(worker.file).mailboxToken.validUntil;
      serverClock = clock;
      let receives = 0;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/receive")) return undefined;
        receives += 1;
        if (receives === 1) return { kind: "drop" };
        if (receives === 2) {
          return { kind: "answer", status: 401, body: JSON.stringify({ error: { code: "mailbox_token_invalid" } }) };
        }
        return undefined;
      });

      const heard = await worker.as(["listen", "--once"]);

      expect([heard.exit, heard.waits]).toEqual([EXIT.ok, [1_000]]);
      expect(callsTo("issue_mailbox_token")).toHaveLength(2);
      expect(callsTo("receive")).toHaveLength(3);
      expect(lines(heard.stdout)).toHaveLength(1);
    });

    it("ends listen as a refusal when the server refuses a token just issued", async () => {
      const { worker } = await team();
      interceptions.push(answering("receive", 401, { code: "mailbox_token_invalid" }, 2));

      const heard = await worker.as(["listen"]);

      expect([heard.exit, heard.stderr]).toEqual([
        EXIT.refused,
        `1970-01-01T00:00:10Z politburo: after 0 s, refused: mailbox_token_invalid\n${REFUSAL_SENTENCES.mailbox_token_invalid}\n`,
      ]);
      expect(callsTo("issue_mailbox_token")).toHaveLength(1);
      expect(callsTo("receive")).toHaveLength(2);
    });

    it("says a drain its renewal told before the new token, which cannot be kept, ends the run (#258)", async () => {
      const { worker } = await team();
      clock = stateIn(worker.file).mailboxToken.validUntil;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/issue_mailbox_token")) return undefined;
        // The state goes while the server answers, so the new token has nowhere to be kept.
        rmSync(worker.file);
        return {
          kind: "answer",
          status: 200,
          body: JSON.stringify({ result: { text: "a-token-never-kept", validUntil: clock + HOUR } }),
          headers: { [DRAIN_HEADER]: DRAIN_TOLD },
        };
      });

      const heard = await worker.as(["listen"]);

      expect(heard.exit).not.toBe(EXIT.ok);
      expect(heard.stdout).toBe(
        "draining: an apply no longer holds this position, so hand over: tell whoever directs you, inform the positions `positions` lists for it, or the owners and admins with `send --to-people` (older servers: `send --to-owners`), of what is unfinished, ack receipt only of the mail you will deal with, then run `hand-over` and stop\n",
      );
      expect(callsTo("receive")).toEqual([]);
    });

    it("says the limit a drain its renewal told gave (#362)", async () => {
      const { worker } = await team();
      clock = stateIn(worker.file).mailboxToken.validUntil;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/issue_mailbox_token")) return undefined;
        rmSync(worker.file);
        return {
          kind: "answer",
          status: 200,
          body: JSON.stringify({ result: { text: "a-token-never-kept", validUntil: clock + HOUR } }),
          headers: { [DRAIN_HEADER]: DRAIN_TOLD, ...limitHeaders("1798200000000", "600000") },
        };
      });

      const heard = await worker.as(["listen"]);

      expect(heard.stdout).toBe(
        `${DRAINING_PLAIN.replace("so hand over:", "so hand over by 2026-12-25T12:00:00.000Z, in 10m:")}\n`,
      );
    });

    it("ends when standard output closes on a drain its renewal told, keeping no token and receiving nothing (#258)", async () => {
      const { worker } = await team();
      clock = stateIn(worker.file).mailboxToken.validUntil;
      const before = stateIn(worker.file).mailboxToken;
      interceptions.push((seen) =>
        seen.path.endsWith("/issue_mailbox_token")
          ? {
              kind: "answer",
              status: 200,
              body: JSON.stringify({ result: { text: "a-token-never-kept", validUntil: clock + HOUR } }),
              headers: { [DRAIN_HEADER]: DRAIN_TOLD },
            }
          : undefined,
      );

      const heard = await worker.as(["listen"], { printsBeforeClosing: 0 });

      expect([heard.exit, heard.stdout]).toEqual([EXIT.fault, ""]);
      expect(stateIn(worker.file).mailboxToken).toEqual(before);
      expect(callsTo("receive")).toEqual([]);
    });

    it("cannot be renewed once a later session holds the position, which ends listen with the stop code", async () => {
      const { worker, enrol } = await team();
      await enrol("payments/worker", "worker-again");
      clock = stateIn(worker.file).mailboxToken.validUntil;

      const heard = await worker.as(["listen"]);

      expect([heard.exit, heard.stderr]).toEqual([
        EXIT.stop,
        `1970-01-01T01:00:10Z politburo: after 0 s, this session must stop (session_replaced): ${REFUSAL_SENTENCES.session_replaced}\n`,
      ]);
      expect(callsTo("receive")).toEqual([]);
    });
  });

  describe("told to stop", () => {
    it("ends with the stop code and one plain line when a later session holds the position", async () => {
      const { worker, enrol } = await team();
      await enrol("payments/worker", "worker-again");

      const heard = await worker.as(["listen"]);

      expect([heard.exit, heard.stderr]).toEqual([
        EXIT.stop,
        `1970-01-01T00:00:10Z politburo: after 0 s, this session must stop (session_replaced): ${REFUSAL_SENTENCES.session_replaced}\n`,
      ]);
      expect(heard.stdout).toBe("");
    });

    it("ends with the stop code when its state file now holds a later session", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) {
          writeFileSync(worker.file, readFileSync(worker.file, "utf8").replace('"generation": 1', '"generation": 2'));
        }
        return undefined;
      });

      const heard = await worker.as(["listen"]);

      expect(heard.exit).toBe(EXIT.stop);
      expect(heard.stderr).toBe(
        `politburo: this session must stop (session_replaced): ${REFUSAL_SENTENCES.session_replaced}\n`,
      );
      expect(lines(heard.stdout)).toHaveLength(1);
      expect(stateIn(worker.file)).toMatchObject({ generation: 2, cursor: 0 });
    });

    /** The file a session's stop is kept in, beside its state. */
    const stopFileOf = (session: Session): string => session.file.replace(/\.json$/, ".stop.json");
    /** A stop as the CLI keeps it, for the session's position at `generation`. */
    const stopOf = (session: Session, generation: number): string => {
      const { server: base } = z.object({ server: z.string() }).parse(JSON.parse(readFileSync(session.file, "utf8")));
      return `${JSON.stringify({ format: 1, server: base, workspace: "acme", position: session.position, generation, code: "session_replaced" }, null, 2)}\n`;
    };
    /** Answers the next receive with a stop, as the server answers a session replaced. */
    const toldToStop = (): ((seen: SeenRequest) => Interception | undefined) =>
      answering("receive", 401, { code: "session_replaced", stop: true });
    /** Puts another session of the position in the state file when the receive is made: by default a later one, as a join into the same home does. */
    const joinedAgainAtReceive =
      (session: Session, by: (text: string) => string = (text) => text.replace('"generation": 1', '"generation": 2')) =>
      (seen: SeenRequest) => {
        if (seen.path.endsWith("/receive")) writeFileSync(session.file, by(readFileSync(session.file, "utf8")));
        return undefined;
      };

    for (const replaced of [
      {
        by: "a later session of the position",
        change: (text: string) => text.replace('"generation": 1', '"generation": 2'),
      },
      {
        by: "a session of the position at another server",
        change: (text: string) => text.replace(/"server": "[^"]+"/, '"server": "https://politburo.example.org"'),
      },
    ]) {
      it(`keeps no stop when its state file now holds ${replaced.by}, so no stop file is left for the hooks`, async () => {
        const { worker } = await team();
        const before = readFileSync(worker.file, "utf8");
        interceptions.push(joinedAgainAtReceive(worker, replaced.change), toldToStop());

        const heard = await worker.as(["listen"]);

        expect(heard.exit).toBe(EXIT.stop);
        expect(readFileSync(worker.file, "utf8")).toBe(replaced.change(before));
        // A stop file of any session makes the tool-use hook's shell start Node on every tool call.
        expect(existsSync(stopFileOf(worker))).toBe(false);
      });
    }

    it("leaves the stop of the newer session that joined its position in the same home as it was", async () => {
      const { worker } = await team();
      const newer = stopOf(worker, 2);
      interceptions.push(
        joinedAgainAtReceive(worker),
        (seen) => {
          if (seen.path.endsWith("/receive")) writeFileSync(stopFileOf(worker), newer);
          return undefined;
        },
        toldToStop(),
      );

      const heard = await worker.as(["listen"]);

      expect(heard.exit).toBe(EXIT.stop);
      expect(readFileSync(stopFileOf(worker), "utf8")).toBe(newer);
    });

    it("never replaces a stop kept for a later generation, even while the state still reads as its own", async () => {
      const { worker } = await team();
      // A later session that joined and was told to stop between this one's reading the state and its writing.
      const newer = stopOf(worker, 2);
      writeFileSync(stopFileOf(worker), newer);
      interceptions.push(toldToStop());

      const heard = await worker.as(["listen"]);

      expect([heard.exit, stateIn(worker.file).generation]).toEqual([EXIT.stop, 1]);
      expect(readFileSync(stopFileOf(worker), "utf8")).toBe(newer);
    });

    for (const other of [
      { what: "an earlier generation's", change: (text: string) => text.replace('"generation": 1', '"generation": 0') },
      {
        what: "a later generation's at another server",
        change: (text: string) =>
          text
            .replace('"generation": 1', '"generation": 2')
            .replace(/"server": "[^"]+"/, '"server": "https://politburo.example.org"'),
      },
      {
        what: "a later generation's of another position, copied in",
        change: (text: string) =>
          text
            .replace('"generation": 1', '"generation": 2')
            .replace(/"position": "[^"]+"/, '"position": "another-position"'),
      },
      {
        what: "a later generation's of another workspace, copied in",
        change: (text: string) =>
          text
            .replace('"generation": 1', '"generation": 2')
            .replace(/"workspace": "[^"]+"/, '"workspace": "elsewhere"'),
      },
    ]) {
      it(`keeps its own stop in place of ${other.what}`, async () => {
        const { worker } = await team();
        writeFileSync(stopFileOf(worker), other.change(stopOf(worker, 1)));
        interceptions.push(toldToStop());

        const heard = await worker.as(["listen"]);

        expect(heard.exit).toBe(EXIT.stop);
        expect(readFileSync(stopFileOf(worker), "utf8")).toBe(stopOf(worker, 1));
      });
    }

    it("says in one line that a stop could not be kept, and still ends with the stop code, in text and in JSON", async () => {
      const { worker, enrol } = await team();
      await enrol("payments/worker", "worker-again");
      // A folder where the stop should be: writing the stop over it fails, whoever runs the test.
      mkdirSync(join(stopFileOf(worker), "inside"), { recursive: true });

      const heard = await worker.as(["listen"]);
      const listed = await worker.as(["inbox", "--json"]);

      expect(heard.exit).toBe(EXIT.stop);
      expect(heard.stderr).toMatch(
        /^politburo: the stop could not be kept for the next hook \([A-Z]+\)\.\n1970-01-01T00:00:10Z politburo: after 0 s, this session must stop \(session_replaced\): /,
      );
      expect(listed.exit).toBe(EXIT.stop);
      const [warning, error] = listed.stderr
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(warning).toEqual({ warning: { code: "stop_not_kept", reason: expect.stringMatching(/^[A-Z]+$/) } });
      expect(error).toMatchObject({ error: { code: "session_replaced", stop: true } });
    });

    it("ends with the fault code when its cursor cannot be kept", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) rmSync(worker.file);
        return undefined;
      });

      const heard = await worker.as(["listen", "--json"]);

      expect(heard.exit).toBe(EXIT.fault);
      expect(JSON.parse(heard.stderr)).toEqual({ error: { code: "state_not_kept", reason: "state_absent" } });
    });

    // The state keeps no record of how the session reported in, so the advice names both ways.
    it("says, when its cursor cannot be kept, to listen again or to run its join or enrol again, in the form the CLI runs in", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) rmSync(worker.file);
        return undefined;
      });

      const heard = await worker.as(["listen"], { cli: "npx -y @politburo/cli@1.2.3" });

      expect(heard.exit).toBe(EXIT.fault);
      // The commands it names are in the form the CLI was run in (#373).
      expect(heard.stderr).toBe(
        "politburo: the cursor could not be kept in the session's state (state_absent). Run listen again, or run npx -y @politburo/cli@1.2.3 join again with the invite this session joined with, or npx -y @politburo/cli@1.2.3 enrol again with the code it enrolled with, whichever way it reported in.\n",
      );
    });
  });

  describe("after a failure or an answer that did not hold", () => {
    it("waits longer each time, up to a bound, then the bound each time", async () => {
      const { worker } = await team();
      const interrupt = new AbortController();

      // The clock does not move, so each empty answer came at once.
      const heard = await worker.as(["listen"], {
        interrupt,
        onSleep: (waits) => {
          if (waits.length === 9) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, BACKOFF_MAX, BACKOFF_MAX]);
      expect(callsTo("receive")).toHaveLength(9);
      expect(heard.stderr.split("\n")[0]).toBe(
        "1970-01-01T00:00:10Z politburo: after 0 s, the server answered at once with no mail, which a busy host does; asking again in 1 s.",
      );
    });

    it("counts an empty answer as held from HELD_MIN, and returns to the first wait after one", async () => {
      const { worker } = await team();
      const interrupt = new AbortController();
      // How far each receive moves the clock while the server answers it.
      const took = [0, HELD_MIN - 1, HELD_MIN, 0];
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) clock += took.shift() ?? 0;
        return undefined;
      });

      const heard = await worker.as(["listen"], {
        interrupt,
        onSleep: (waits) => {
          if (waits.length === 3) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.waits).toEqual([1_000, 2_000, 1_000]);
      expect(callsTo("receive")).toHaveLength(4);
    });

    it("waits after a fault or a network failure, and returns to the first wait after mail", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const interrupt = new AbortController();
      let receives = 0;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/receive")) return undefined;
        receives += 1;
        if (receives === 1) return { kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) };
        if (receives === 2) return { kind: "drop" };
        return undefined;
      });

      const heard = await worker.as(["listen", "--json"], {
        interrupt,
        onSleep: (waits) => {
          if (waits.length === 3) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      // The fault, the network failure, then mail; then an empty answer at once starts again from the first.
      expect(heard.waits).toEqual([1_000, 2_000, 1_000]);
      expect(
        heard.stdout
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([{ delivery: expect.any(String), message: expect.any(String), cursor: expect.any(Number) }]);
      expect(
        heard.stderr
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([
        {
          at: "1970-01-01T00:00:10Z",
          ranSeconds: 0,
          waiting: { code: "fault", status: 500, reason: "the server answered 500 fault", milliseconds: 1_000 },
        },
        {
          at: "1970-01-01T00:00:10Z",
          ranSeconds: 0,
          waiting: { code: "network", reason: expect.any(String), milliseconds: 2_000 },
        },
        { at: "1970-01-01T00:00:10Z", ranSeconds: 0, waiting: { code: "not_held", milliseconds: 1_000 } },
      ]);
    });

    it("waits after the host's 503 host_unavailable as after a fault, saying it is passing, and then hears the mail", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const interrupt = new AbortController();
      let receives = 0;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/receive")) return undefined;
        receives += 1;
        return receives <= 2
          ? { kind: "answer", status: 503, body: JSON.stringify({ error: { code: "host_unavailable" } }) }
          : undefined;
      });

      const heard = await worker.as(["listen"], {
        interrupt,
        onSleep: (waits) => {
          if (waits.length === 3) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      // Two of them back off as faults do, then mail; then an empty answer at once starts again from the first.
      expect(heard.waits).toEqual([1_000, 2_000, 1_000]);
      expect(heard.stdout.trimEnd().split("\n")).toHaveLength(1);
      const unavailable =
        "1970-01-01T00:00:10Z politburo: after 0 s, the server failed: the server answered 503 host_unavailable, which the server gives while it restarts; asking again shortly is expected to work;";
      expect(heard.stderr.split("\n").slice(0, 2)).toEqual([
        `${unavailable} asking again in 1 s.`,
        `${unavailable} asking again in 2 s.`,
      ]);
    });

    it("waits after a failure to renew its token, renews it then, and receives with it whatever its clock says", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      // Its clock is an hour ahead of the server's, so every token the server issues looks spent to it.
      clock = stateIn(worker.file).mailboxToken.validUntil;
      interceptions.push((seen) =>
        seen.path.endsWith("/issue_mailbox_token") && callsTo("issue_mailbox_token").length === 1
          ? { kind: "drop" }
          : undefined,
      );

      const heard = await worker.as(["listen", "--once"]);

      expect([heard.exit, heard.waits]).toEqual([EXIT.ok, [1_000]]);
      expect(callsTo("issue_mailbox_token")).toHaveLength(2);
      expect(callsTo("receive")).toHaveLength(1);
      expect(lines(heard.stdout)).toHaveLength(1);
    });
  });

  describe("an outage (#222)", () => {
    const fault: Interception = { kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) };
    const failingLine = serverFailingLine({ afterMs: OUTAGE_AFTER_MS, everyMs: OUTAGE_ASK_EVERY_MS });
    // The longest wait, so a failed receive may count up to 330 s (the wait and the client's 30 s more), and a
    // failed renewal or charter fetch 30 s, the client's own timeout.
    const LONG = ["--wait", "300000"] as const;
    /**
     * Answers each call to `operation` in turn from `steps`: a fault once the
     * clock has moved on by the step's `ran` while it is answered, or the
     * server's own answer for one marked `pass`, and the server's own past the
     * last; a step's `fail` answers it otherwise than with a fault. The test's
     * waits do not move the clock, so what an outage counts is what the steps
     * ran and what the listener waited.
     */
    const outage =
      (
        operation: string,
        steps: readonly {
          readonly ran?: number;
          readonly pass?: true;
          readonly fail?: Interception;
        }[],
      ) =>
      (seen: SeenRequest): Interception | undefined => {
        if (!seen.path.endsWith(`/${operation}`)) return undefined;
        const step = steps[callsTo(operation).length - 1];
        if (step === undefined) return undefined;
        clock += step.ran ?? 0;
        return step.pass === true ? undefined : (step.fail ?? fault);
      };
    // Two failed calls and the 1 s wait between them: 300 + 1 + 299 s, ten minutes.
    const tenMinutes = [{ ran: 300_000 }, { ran: 299_000 }] as const;

    it("says once, when its failed calls and its waits come to ten minutes, that the server fails, then asks every five", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      interceptions.push(outage("receive", [...tenMinutes, {}]));

      const heard = await worker.as(["listen", "--once", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.waits).toEqual([1_000, OUTAGE_ASK_EVERY_MS, OUTAGE_ASK_EVERY_MS]);
      const [failing, answering, notice] = heard.stdout.trimEnd().split("\n");
      expect([failing, answering]).toEqual([failingLine, SERVER_ANSWERING_LINE]);
      expect(notice).toMatch(/^[\w-]+ [\w-]+ [0-9]+$/);
      expect(heard.stdout.trimEnd().split("\n")).toHaveLength(3);
      expect(heard.stderr.trimEnd().split("\n").at(-1)).toMatch(/; asking again in 300 s\.$/);
    });

    it("says nothing a millisecond short of ten minutes", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      // 300 + 1 + 298.999 s; the next wait, 2 s, takes it past, so the third failure is told.
      interceptions.push(outage("receive", [{ ran: 300_000 }, { ran: 298_999 }, {}]));

      const heard = await worker.as(["listen", "--once", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.waits).toEqual([1_000, 2_000, OUTAGE_ASK_EVERY_MS]);
      expect(heard.stdout.trimEnd().split("\n").slice(0, 2)).toEqual([failingLine, SERVER_ANSWERING_LINE]);
    });

    it.each([
      [268_999, false],
      [269_000, true],
    ] as const)(
      "counts no more of a failed receive than the longest that call may run, so a machine that slept makes no outage (a second call of %i ms told: %s)",
      async (second, told) => {
        const { lead, worker } = await team();
        await send(lead, worker);
        // A first call that ran twenty minutes, as one does across a sleep, counts 330 s: 330 + 1 + the second is ten minutes at 269 s.
        interceptions.push(outage("receive", [{ ran: 1_200_000 }, { ran: second }]));

        const heard = await worker.as(["listen", "--once", ...LONG]);

        expect(heard.exit).toBe(EXIT.ok);
        expect(heard.stdout.includes(failingLine)).toBe(told);
        expect(heard.waits).toEqual([1_000, told ? OUTAGE_ASK_EVERY_MS : 2_000]);
      },
    );

    it("counts nothing for a failed call whose clock went back", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      // 300 + 1 + 0 + 2 + 299 s: told at the third; a call counted as -300 s would leave it at 302 s.
      interceptions.push(outage("receive", [{ ran: 300_000 }, { ran: -300_000 }, { ran: 299_000 }]));

      const heard = await worker.as(["listen", "--once", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.waits).toEqual([1_000, 2_000, OUTAGE_ASK_EVERY_MS]);
      expect(heard.stdout).toContain(failingLine);
    });

    it("names the README's section, so the person who runs the host knows where to look", () => {
      expect(failingLine).toMatch(/^server failing: every call to the server has failed for 10 minutes, /);
      expect(failingLine).toContain("asks every 5 minutes until it answers");
      expect(failingLine).toContain(
        "'When every call fails' in Politburo's README says: https://github.com/politburo/politburo#when-every-call-fails",
      );
      expect([OUTAGE_AFTER_MS, OUTAGE_ASK_EVERY_MS]).toEqual([600_000, 300_000]);
    });

    it("counts the ten minutes afresh after any answer, an empty one that did not hold included", async () => {
      const { worker } = await team();
      const interrupt = new AbortController();
      // The second receive is answered at once with no mail, and the third fails after 299 s: counted
      // from the first, that would be ten minutes, so only a count started afresh says nothing.
      interceptions.push(outage("receive", [{ ran: 300_000 }, { pass: true }, { ran: 299_000 }]));

      const heard = await worker.as(["listen", ...LONG], {
        interrupt,
        onSleep: (waits) => {
          if (waits.length === 3) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.stderr).toContain("the server answered at once with no mail");
      expect(heard.stdout).toBe("");
      expect(heard.waits).not.toContain(OUTAGE_ASK_EVERY_MS);
    });

    it("takes a renewed mailbox token as the server answering, and its next failure as a new outage", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const validUntil = stateIn(worker.file).mailboxToken.validUntil;
      // Told at the second fault, which also moves the clock to the token's end, so the next turn renews it.
      interceptions.push(outage("receive", [{ ran: 300_000 }, { ran: validUntil - START - 300_000 }, {}]));

      const heard = await worker.as(["listen", "--once", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(callsTo("issue_mailbox_token").length).toBeGreaterThan(0);
      expect(heard.stdout.trimEnd().split("\n").slice(0, 2)).toEqual([failingLine, SERVER_ANSWERING_LINE]);
      expect(heard.waits[1]).toBe(OUTAGE_ASK_EVERY_MS);
      expect(heard.waits[2]).toBeLessThan(OUTAGE_ASK_EVERY_MS);
    });

    it("counts a network failure as it counts a fault", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const drop: Interception = { kind: "drop" };
      interceptions.push(
        outage(
          "receive",
          tenMinutes.map((step) => ({ ...step, fail: drop })),
        ),
      );

      const heard = await worker.as(["listen", "--once", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.waits).toEqual([1_000, OUTAGE_ASK_EVERY_MS]);
      expect(heard.stdout.trimEnd().split("\n").slice(0, 2)).toEqual([failingLine, SERVER_ANSWERING_LINE]);
    });

    it("takes a refusal of a mailbox token it has used as the server answering", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const stale: Interception = {
        kind: "answer",
        status: 401,
        body: JSON.stringify({ error: { code: "mailbox_token_invalid" } }),
      };
      interceptions.push(outage("receive", [...tenMinutes, { fail: stale }]));
      // The renewal that refusal asks for fails, which starts a new outage rather than going on with the old.
      interceptions.push(outage("issue_mailbox_token", [{}]));

      const heard = await worker.as(["listen", "--once", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.stdout.trimEnd().split("\n").slice(0, 2)).toEqual([failingLine, SERVER_ANSWERING_LINE]);
      expect(heard.waits.slice(0, 2)).toEqual([1_000, OUTAGE_ASK_EVERY_MS]);
      expect(heard.waits[2]).toBeLessThan(OUTAGE_ASK_EVERY_MS);
    });

    it("takes a fetched charter as the server answering", async () => {
      const { worker } = await team();
      writeFileSync(dueFile(worker), "{}\n");
      // A fetch counts 30 s at most, so the outage takes many: every receive between them fails too, so the
      // fetch that passes is the one answer the listener meets.
      const fetches = Array.from({ length: 12 }, () => ({ ran: 30_000 }));
      let sleeps = 0;
      let answeredAfter: number | undefined;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/fetch_charter") && callsTo("fetch_charter").length === fetches.length + 1)
          answeredAfter = sleeps;
        return undefined;
      });
      interceptions.push(outage("fetch_charter", [...fetches, { pass: true }]));
      interceptions.push(
        outage(
          "receive",
          Array.from({ length: 60 }, () => ({})),
        ),
      );
      const interrupt = new AbortController();

      const heard = await worker.as(["listen", ...LONG], {
        interrupt,
        onSleep: (waits) => {
          sleeps = waits.length;
          if (waits.length === 40) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.stdout.trimEnd().split("\n").slice(0, 2)).toEqual([failingLine, SERVER_ANSWERING_LINE]);
      expect(heard.waits).toContain(OUTAGE_ASK_EVERY_MS);
      expect(heard.stderr).not.toContain("answered at once");
      expect(callsTo("fetch_charter").length).toBe(13);
      // The first failure after the fetched charter waits the backoff's first second, as a new outage's does.
      expect(answeredAfter).toBeDefined();
      expect(heard.waits[answeredAfter ?? 0]).toBe(1_000);
    });

    it("counts no more of a failed renewal than the client's timeout, whatever the wait", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const validUntil = stateIn(worker.file).mailboxToken.validUntil;
      // A receive that slept to the token's end counts 330 s, and a renewal that slept 330 s more counts 30, short
      // of ten minutes; counted at a receive's limit the two would be 661 s.
      interceptions.push(outage("receive", [{ ran: validUntil - START }]));
      interceptions.push(outage("issue_mailbox_token", [{ ran: 330_000 }]));

      const heard = await worker.as(["listen", "--once", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(callsTo("issue_mailbox_token").length).toBe(2);
      expect(heard.stdout).not.toContain("server failing:");
      expect(heard.waits).toEqual([1_000, 2_000]);
    });

    it.each([
      [236_999, false],
      [237_000, true],
    ] as const)(
      "counts a failed renewal as 30 s, its timeout, to the millisecond (a receive of %i ms before it told: %s)",
      async (second, told) => {
        const { lead, worker } = await team();
        await send(lead, worker);
        const validUntil = stateIn(worker.file).mailboxToken.validUntil;
        // A first receive that runs to five minutes before the token's end counts 330 s and leaves the token
        // good for one more; the second moves the clock past that, so a renewal follows. 330 + 1 + the second + 2 +
        // 30 s is ten minutes at a second receive of 237 s, and a renewal counted a millisecond more or less moves it.
        interceptions.push(outage("receive", [{ ran: validUntil - START - 300_000 }, { ran: second }]));
        interceptions.push(outage("issue_mailbox_token", [{ ran: 330_000 }]));

        const heard = await worker.as(["listen", "--once", ...LONG]);

        expect(heard.exit).toBe(EXIT.ok);
        expect(callsTo("issue_mailbox_token").length).toBe(2);
        expect(heard.stdout.includes(failingLine)).toBe(told);
        expect(heard.waits).toEqual([1_000, 2_000, told ? OUTAGE_ASK_EVERY_MS : 4_000]);
      },
    );

    it.each([
      [235_999, false],
      [236_000, true],
    ] as const)(
      "counts a failed charter fetch as 30 s, its timeout, to the millisecond (a receive of %i ms between told: %s)",
      async (receive, told) => {
        const { worker } = await team();
        writeFileSync(dueFile(worker), "{}\n");
        // Seven fetches of 330 s count 30 s each, and their waits, 1 to 60 s, come to 123 s: 333 s when the last
        // wait owes a receive. That receive, its 1 s wait and an eighth fetch's 30 s are ten minutes at 236 s.
        interceptions.push(
          outage(
            "fetch_charter",
            Array.from({ length: 8 }, () => ({ ran: 330_000 })),
          ),
        );
        interceptions.push(outage("receive", [{ ran: receive }]));
        const interrupt = new AbortController();

        const heard = await worker.as(["listen", ...LONG], {
          interrupt,
          onSleep: (waits) => {
            if (waits.length === 9) interrupt.abort();
          },
        });

        expect(heard.exit).toBe(EXIT.ok);
        expect(callsTo("fetch_charter").length).toBe(8);
        expect(heard.stdout.includes(failingLine)).toBe(told);
        expect(heard.waits).toEqual([
          1_000,
          2_000,
          4_000,
          8_000,
          16_000,
          32_000,
          60_000,
          1_000,
          told ? OUTAGE_ASK_EVERY_MS : 60_000,
        ]);
      },
    );

    it("counts no more of a failed charter fetch than the client's timeout, whatever the wait", async () => {
      const { worker } = await team();
      writeFileSync(dueFile(worker), "{}\n");
      // Two fetches that slept through 330 s each: counted at a receive's limit they would be ten minutes.
      interceptions.push(outage("fetch_charter", [{ ran: 330_000 }, { ran: 330_000 }, { pass: true }]));
      const interrupt = new AbortController();

      const heard = await worker.as(["listen", ...LONG], {
        interrupt,
        onSleep: (waits) => {
          if (waits.length === 2) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.stdout).toBe("");
      expect(heard.waits).toEqual([1_000, 2_000]);
    });

    it("says both as JSON objects with --json, with how long the calls failed in whole seconds", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      // 300 + 1 + 299.999 s is 600.999 s, cut to 600.
      interceptions.push(outage("receive", [{ ran: 300_000 }, { ran: 299_999 }]));

      const heard = await worker.as(["listen", "--once", "--json", ...LONG]);

      expect(heard.exit).toBe(EXIT.ok);
      const [failing, answering] = heard.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect([failing, answering]).toEqual([
        { server: { failing: true, seconds: 600 } },
        { server: { answering: true } },
      ]);
    });

    it("ends a five-minute wait at an interrupt, with its cursor kept", async () => {
      const { worker } = await team();
      const interrupt = new AbortController();
      interceptions.push(outage("receive", tenMinutes));

      const heard = await worker.as(["listen", ...LONG], {
        interrupt,
        onSleep: (waits) => {
          if (waits.at(-1) === OUTAGE_ASK_EVERY_MS) interrupt.abort();
        },
      });

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.waits).toEqual([1_000, OUTAGE_ASK_EVERY_MS]);
      expect(callsTo("receive")).toHaveLength(2);
    });

    it("ends the run when the failing line cannot be written, as for any line it prints", async () => {
      const { worker } = await team();
      interceptions.push(outage("receive", tenMinutes));

      const heard = await worker.as(["listen", ...LONG], { printsBeforeClosing: 0 });

      expect(heard.exit).toBe(EXIT.fault);
      expect(heard.waits).toEqual([1_000]);
      expect(callsTo("receive")).toHaveLength(2);
    });

    it("ends the run when the answering line cannot be written", async () => {
      const { worker } = await team();
      // The third receive is answered at once with no mail, so the line that the server answers is the next printed.
      interceptions.push(outage("receive", [...tenMinutes, { pass: true }]));

      const heard = await worker.as(["listen", ...LONG], { printsBeforeClosing: 1 });

      expect(heard.exit).toBe(EXIT.fault);
      expect(heard.stdout).toBe(`${failingLine}\n`);
      expect(heard.waits).toEqual([1_000, OUTAGE_ASK_EVERY_MS]);
      expect(callsTo("receive")).toHaveLength(3);
    });
  });

  describe("a line about a failed call", () => {
    /** Fails the first call to `operation`, as `failure` says, once it has run `ran` milliseconds by listen's clock. */
    const failingAfter =
      (operation: string, ran: number, failure: Interception) =>
      (seen: SeenRequest): Interception | undefined => {
        if (!seen.path.endsWith(`/${operation}`) || callsTo(operation).length !== 1) return undefined;
        clock += ran;
        return failure;
      };
    const fault: Interception = { kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) };

    it("starts with the time it failed in UTC to the second, and says how long it ran in whole seconds", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      // Ends at 51.999 seconds past the epoch, after 41.999 seconds: both are cut, not rounded.
      interceptions.push(failingAfter("receive", 41_999, fault));

      const heard = await worker.as(["listen", "--once"]);

      expect([heard.exit, heard.waits]).toEqual([EXIT.ok, [1_000]]);
      expect(heard.stderr).toBe(
        "1970-01-01T00:00:51Z politburo: after 41 s, the server failed: the server answered 500 fault; asking again in 1 s.\n",
      );
    });

    it("leaves the notice's line on standard output as it was", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      interceptions.push(failingAfter("receive", 41_999, fault));

      const heard = await worker.as(["listen", "--once"]);

      const [notice] = lines(heard.stdout);
      expect(heard.stdout).toBe(`${notice?.delivery} ${notice?.message} ${notice?.cursor}\n`);
      expect(heard.stdout).toMatch(/^[\w-]+ [\w-]+ [0-9]+\n$/);
    });

    it("carries the time and the seconds first in its JSON object with --json", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      interceptions.push(failingAfter("receive", 41_999, { kind: "drop" }));

      const heard = await worker.as(["listen", "--once", "--json"]);

      expect(heard.exit).toBe(EXIT.ok);
      const line = JSON.parse(heard.stderr);
      expect(line).toEqual({
        at: "1970-01-01T00:00:51Z",
        ranSeconds: 41,
        waiting: { code: "network", reason: expect.any(String), milliseconds: 1_000 },
      });
      expect(Object.keys(line)[0]).toBe("at");
    });

    it("times a failure to renew the mailbox token from that call's own start", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      clock = stateIn(worker.file).mailboxToken.validUntil;
      interceptions.push(failingAfter("issue_mailbox_token", 7_500, fault));

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(heard.stderr).toBe(
        "1970-01-01T01:00:17Z politburo: after 7 s, the server failed: the server answered 500 fault; asking again in 1 s.\n",
      );
    });

    it("of a refusal that ends listen carries them too, in its JSON object as well", async () => {
      const { worker } = await team();
      let receives = 0;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/receive")) return undefined;
        receives += 1;
        // The second, with the token just issued, ends listen after 3 seconds.
        if (receives === 2) clock += 3_000;
        return { kind: "answer", status: 401, body: JSON.stringify({ error: { code: "mailbox_token_invalid" } }) };
      });

      const heard = await worker.as(["listen", "--json"]);

      expect(heard.exit).toBe(EXIT.refused);
      expect(JSON.parse(heard.stderr)).toEqual({
        at: "1970-01-01T00:00:13Z",
        ranSeconds: 3,
        error: { code: "mailbox_token_invalid" },
      });
    });

    it("of a stop carries them in its JSON object", async () => {
      const { worker, enrol } = await team();
      await enrol("payments/worker", "worker-again");

      const heard = await worker.as(["listen", "--json"]);

      expect(heard.exit).toBe(EXIT.stop);
      expect(JSON.parse(heard.stderr)).toEqual({
        at: "1970-01-01T00:00:10Z",
        ranSeconds: 0,
        error: { code: "session_replaced", stop: true },
      });
    });
  });

  describe("the file that says it is running (#255)", () => {
    it("promises, before each receive, to write again within the hold, the call's own time and the grace", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      let during: Record<string, unknown> | undefined;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) during = listenerIn(worker);
        return undefined;
      });

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(during).toMatchObject({
        format: 1,
        position: worker.position,
        generation: 1,
        until: START + LISTEN_WAIT_DEFAULT + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS,
        // The machine and the process a hook asks the operating system about, still listening.
        machine: thisMachine().name,
        process: process.pid,
        state: "listening",
      });
      // The default wait and the call's own time are confirmed in the least time, so the file keeps no `within`
      // (#263), and the hooks of cli-v0.7.0, whose schema is strict, still read it; nor does an ended listener's.
      const ended = listenerIn(worker);
      expect([
        during === undefined ? "none" : Object.hasOwn(during, "within"),
        ended === undefined ? "none" : Object.hasOwn(ended, "within"),
      ]).toEqual([false, false]);
      expect(RELEASED_LISTENER_SCHEMA.safeParse(during).success).toBe(true);
      expect(RELEASED_LISTENER_SCHEMA.safeParse(ended).success).toBe(true);
      expect(ended).toMatchObject({ state: "ended" });
    });

    it("keeps `within` for a wait one millisecond over the default, which a hook confirms in longer than the least", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      let during: Record<string, unknown> | undefined;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) during = listenerIn(worker);
        return undefined;
      });

      const heard = await worker.as(["listen", "--once", "--wait", `${LISTEN_WAIT_DEFAULT + 1}`]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(during).toMatchObject({ state: "listening", within: LISTEN_WAIT_DEFAULT + 1 + CALL_TIMEOUT_DEFAULT });
    });

    it("promises, before a receive asked to wait the longest, to write again within that wait and the call's own time", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      let during: Record<string, unknown> | undefined;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) during = listenerIn(worker);
        return undefined;
      });

      const heard = await worker.as(["listen", "--once", "--wait", `${LISTEN_WAIT_MAX}`]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(during).toMatchObject({
        until: START + LISTEN_WAIT_MAX + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS,
        within: LISTEN_WAIT_MAX + CALL_TIMEOUT_DEFAULT,
      });
    });

    it("runs where the operating system gives the machine no name, and keeps a file that names no machine", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      let during: Record<string, unknown> | undefined;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) during = listenerIn(worker);
        return undefined;
      });

      const heard = await worker.as(["listen", "--once"], { machine: { ...thisMachine(), name: "" } });

      expect([heard.exit, heard.stderr]).toEqual([EXIT.ok, ""]);
      expect(heard.stdout).not.toBe("");
      expect(during).toMatchObject({ machine: "", process: process.pid, state: "listening" });
      expect(listenerIn(worker)).toMatchObject({ machine: "", state: "ended" });
    });

    it("promises, before it renews its mailbox token, to write again within the call's own time and the grace", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      clock = stateIn(worker.file).mailboxToken.validUntil - LISTEN_WAIT_DEFAULT + 1;
      serverClock = clock;
      const renewingAt = clock;
      let during: Record<string, unknown> | undefined;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/issue_mailbox_token")) during = listenerIn(worker);
        return undefined;
      });

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(callsTo("issue_mailbox_token")).toHaveLength(1);
      expect(during).toMatchObject({
        until: renewingAt + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS,
      });
      expect(during === undefined ? "none" : Object.hasOwn(during, "within")).toBe(false);
    });

    it("promises, before it fetches a charter left due, to write again within the call's own time and the grace", async () => {
      const { worker } = await team();
      writeFileSync(dueFile(worker), "{}\n");
      let during: Record<string, unknown> | undefined;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/fetch_charter")) during = listenerIn(worker);
        return undefined;
      });

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(callsTo("fetch_charter")).toHaveLength(1);
      expect(during).toMatchObject({ until: START + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS });
    });

    it("promises, before each wait after a failure, to write again within the wait and the grace", async () => {
      const { worker } = await team();
      interceptions.push(() => ({ kind: "drop" }));
      const interrupt = new AbortController();
      let during: Record<string, unknown> | undefined;

      await worker.as(["listen"], {
        interrupt,
        onSleep: () => {
          during = listenerIn(worker);
          interrupt.abort();
        },
      });

      expect(during).toMatchObject({ until: START + 1_000 + LISTENER_GRACE_MS });
    });

    it("leaves, after a run that printed its notices, the time the agent takes to arm it again", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(listenerIn(worker)).toMatchObject({ generation: 1, until: START + LISTENER_REARM_MS, state: "ended" });
    });

    it("leaves the file after an interrupt, a harness's end of it, promising the time to arm it again", async () => {
      const { worker } = await team();
      holding = true;
      const interrupt = new AbortController();
      void nextHold().then(() => interrupt.abort());

      const heard = await worker.as(["listen"], { interrupt });

      expect(heard.exit).toBe(EXIT.ok);
      expect(listenerIn(worker)).toMatchObject({ until: START + LISTENER_REARM_MS, state: "ended" });
    });

    it("leaves the file after a refusal, which the agent arms it again after", async () => {
      const { worker } = await team();
      interceptions.push(answering("receive", 401, { code: "mailbox_token_invalid" }, 2));

      const heard = await worker.as(["listen"]);

      expect(heard.exit).toBe(EXIT.refused);
      expect(listenerIn(worker)).toMatchObject({ until: START + LISTENER_REARM_MS, state: "ended" });
    });

    it("takes its file away after a stop, since the agent must not arm it again", async () => {
      const { worker, enrol } = await team();
      await enrol("payments/worker", "worker-again");

      const heard = await worker.as(["listen"]);

      expect(heard.exit).toBe(EXIT.stop);
      expect(existsSync(listenerFileOf(worker))).toBe(false);
    });

    it("takes away after a stop only a file it kept itself", async () => {
      const { worker, enrol } = await team();
      await enrol("payments/worker", "worker-again");
      let other = "";
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) {
          other = readFileSync(listenerFileOf(worker), "utf8").replace(/"id": "[^"]*"/, '"id": "another-run"');
          writeFileSync(listenerFileOf(worker), other);
        }
        return undefined;
      });

      const heard = await worker.as(["listen"]);

      expect(heard.exit).toBe(EXIT.stop);
      expect(other).toContain("another-run");
      expect(readFileSync(listenerFileOf(worker), "utf8")).toBe(other);
    });

    /** Binds the worker's state to a harness session, as the tool-use hook does after enrol (#192). */
    const bindWorker = (worker: Session): void => {
      const state: unknown = JSON.parse(readFileSync(worker.file, "utf8"));
      if (typeof state !== "object" || state === null || !("server" in state)) throw new Error("Not state");
      writeFileSync(
        join(worker.home, "sessions", "acme", `${worker.position}.binding-1.json`),
        `${JSON.stringify({ format: 1, server: state.server, workspace: "acme", position: worker.position, generation: 1, session: "session-a" }, null, 2)}\n`,
      );
    };
    /** Another run's promise to be listening, from a process that runs on this machine: the test's parent. */
    const anotherRun = (worker: Session): string =>
      readFileSync(listenerFileOf(worker), "utf8")
        .replace(/"id": "[^"]*"/, '"id": "another-run"')
        .replace(/"process": \d+/, `"process": ${process.ppid}`);
    /** Listens, interrupted at its third receive, so a run that does not end on its own ends there. */
    const listenThreeTimes = async (worker: Session, atFirst: () => void, machine = thisMachine()): Promise<Ran> => {
      const interrupt = new AbortController();
      let receives = 0;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/receive")) return undefined;
        receives += 1;
        if (receives === 1) atFirst();
        if (receives === 3) interrupt.abort();
        return undefined;
      });
      return worker.as(["listen"], { interrupt, machine });
    };

    it("prints and keeps nothing of a receive answered after a later run running on this machine replaced its promise, in a home bound to a session, so the mail is left for that run (#348)", async () => {
      const { lead, worker } = await team();
      bindWorker(worker);
      // Mail waiting, so the first receive answers with a notice at once, after the promise was replaced.
      await send(lead, worker);
      const cursorOf = (): unknown =>
        z.object({ cursor: z.number() }).parse(JSON.parse(readFileSync(worker.file, "utf8"))).cursor;
      const before = cursorOf();
      let other = "";

      const heard = await listenThreeTimes(worker, () => {
        other = anotherRun(worker);
        writeFileSync(listenerFileOf(worker), other);
      });

      expect([heard.exit, heard.stderr, heard.stdout]).toEqual([EXIT.ok, "", `${TAKEN_OVER_LINE}\n`]);
      expect(cursorOf()).toBe(before);
      expect(callsTo("receive")).toHaveLength(1);
      expect(readFileSync(listenerFileOf(worker), "utf8")).toBe(other);
    });

    /** Listens, the first call to `operation` answered with `status` once `replace` has run, interrupted at the third receive. */
    const listenAnswering = async (
      worker: Session,
      given: {
        readonly operation: string;
        readonly status: number;
        readonly code: string;
        readonly replace: () => void;
      },
      onSleep?: () => void,
    ): Promise<Ran> => {
      const interrupt = new AbortController();
      let answered = false;
      let receives = 0;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) {
          receives += 1;
          if (receives === 3) interrupt.abort();
        }
        if (answered || !seen.path.endsWith(`/${given.operation}`)) return undefined;
        answered = true;
        given.replace();
        return { kind: "answer", status: given.status, body: JSON.stringify({ error: { code: given.code } }) };
      });
      return worker.as(["listen"], { interrupt, ...(onSleep === undefined ? {} : { onSleep }) });
    };

    it("waits no more once a later run replaced its promise during a receive that failed, and ends (#348)", async () => {
      const { worker } = await team();
      bindWorker(worker);
      let other = "";

      const heard = await listenAnswering(worker, {
        operation: "receive",
        status: 500,
        code: "internal",
        replace: () => {
          other = anotherRun(worker);
          writeFileSync(listenerFileOf(worker), other);
        },
      });

      expect([heard.exit, heard.stdout, heard.waits]).toEqual([EXIT.ok, `${TAKEN_OVER_LINE}\n`, []]);
      expect(callsTo("receive")).toHaveLength(1);
      expect(readFileSync(listenerFileOf(worker), "utf8")).toBe(other);
    });

    it("prints nothing again of a list answered after a later run replaced its promise, and ends (#523)", async () => {
      const { lead, worker } = await team();
      bindWorker(worker);
      await send(lead, worker);
      await worker.as(["listen", "--once"]);
      clock += 1_000;
      let other = "";
      interceptions.push((seen) => {
        if (seen.path.endsWith("/list_unacked") && other === "") {
          other = anotherRun(worker);
          writeFileSync(listenerFileOf(worker), other);
        }
        return undefined;
      });
      const receives = callsTo("receive").length;

      const heard = await listenThreeTimes(worker, () => {});

      expect([heard.exit, heard.stdout]).toEqual([EXIT.ok, `${TAKEN_OVER_LINE}\n`]);
      expect(callsTo("receive")).toHaveLength(receives);
    });

    it("makes no receive more once a later run replaced its promise during its wait after a failed receive (#348)", async () => {
      const { worker } = await team();
      bindWorker(worker);
      let other = "";

      const heard = await listenAnswering(
        worker,
        { operation: "receive", status: 500, code: "internal", replace: () => {} },
        () => {
          other = anotherRun(worker);
          writeFileSync(listenerFileOf(worker), other);
        },
      );

      expect([heard.exit, heard.stdout, heard.waits.length]).toEqual([EXIT.ok, `${TAKEN_OVER_LINE}\n`, 1]);
      expect(callsTo("receive")).toHaveLength(1);
      expect(readFileSync(listenerFileOf(worker), "utf8")).toBe(other);
    });

    it("asks for no mailbox token once a later run replaced its promise during a receive whose token was refused (#348)", async () => {
      const { worker } = await team();
      bindWorker(worker);
      let other = "";

      const heard = await listenAnswering(worker, {
        operation: "receive",
        status: 401,
        code: "mailbox_token_invalid",
        replace: () => {
          other = anotherRun(worker);
          writeFileSync(listenerFileOf(worker), other);
        },
      });

      expect([heard.exit, heard.stdout]).toEqual([EXIT.ok, `${TAKEN_OVER_LINE}\n`]);
      expect(callsTo("issue_mailbox_token")).toEqual([]);
      expect(readFileSync(listenerFileOf(worker), "utf8")).toBe(other);
    });

    it("runs on in its place when another run's promise was kept before its own first, since the run armed later wins (#348)", async () => {
      const { worker } = await team();
      bindWorker(worker);
      const state: unknown = JSON.parse(readFileSync(worker.file, "utf8"));
      if (typeof state !== "object" || state === null || !("server" in state)) throw new Error("Not state");
      const earlier = {
        format: 1,
        server: state.server,
        workspace: "acme",
        position: worker.position,
        generation: 1,
        id: "another-run",
        until: START + 600_000,
        machine: thisMachine().name,
        process: process.ppid,
        state: "listening",
      };
      writeFileSync(listenerFileOf(worker), `${JSON.stringify(earlier, null, 2)}\n`);

      const heard = await listenThreeTimes(worker, () => {});

      expect(heard.exit).toBe(EXIT.ok);
      expect(callsTo("receive").length).toBeGreaterThanOrEqual(3);
      expect(listenerIn(worker)).toMatchObject({ process: process.pid, state: "ended" });
    });

    it("runs on when the run that replaced its promise is not running, is not listening, is of another machine or of a machine with no name, or is this process (#348)", async () => {
      const { worker } = await team();
      bindWorker(worker);
      for (const replace of [
        (text: string) => text.replace(/"process": \d+/, '"process": 4194305'),
        (text: string) => text.replace(/"state": "listening"/, '"state": "ended"'),
        (text: string) => text.replace(/"machine": "[^"]*"/, '"machine": "another-machine"'),
        (text: string) => text.replace(/"machine": "[^"]*"/, '"machine": ""'),
        (text: string) => text.replace(/"process": \d+/, `"process": ${process.pid}`),
      ]) {
        const heard = await listenThreeTimes(worker, () => {
          writeFileSync(listenerFileOf(worker), replace(anotherRun(worker)));
        });

        expect([heard.exit, heard.stdout.includes("taken over:")]).toEqual([EXIT.ok, false]);
        expect(listenerIn(worker)).toMatchObject({ process: process.pid, state: "ended" });
        interceptions.length = 0;
      }
      expect(callsTo("receive").length).toBeGreaterThanOrEqual(15);
    });

    it("runs on when it and the run that replaced its promise both run on a machine with no name, which may be two machines (#348)", async () => {
      const { worker } = await team();
      bindWorker(worker);

      const heard = await listenThreeTimes(worker, () => writeFileSync(listenerFileOf(worker), anotherRun(worker)), {
        ...thisMachine(),
        name: "",
      });

      expect([heard.exit, heard.stdout.includes("taken over:")]).toEqual([EXIT.ok, false]);
      expect(callsTo("receive").length).toBeGreaterThanOrEqual(3);
    });

    it("runs on, as before #348, in a home no session is bound to, though a later running run replaced its promise", async () => {
      const { worker } = await team();

      const heard = await listenThreeTimes(worker, () => {
        writeFileSync(listenerFileOf(worker), anotherRun(worker));
      });

      expect(heard.exit).toBe(EXIT.ok);
      expect(callsTo("receive").length).toBeGreaterThanOrEqual(3);
      expect(listenerIn(worker)).toMatchObject({ process: process.pid, state: "ended" });
    });

    it("never writes over the file of a later generation of its position", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const later = `${JSON.stringify(
        {
          format: 1,
          server: server.url,
          workspace: "acme",
          position: worker.position,
          generation: 2,
          id: "later",
          until: 1,
          machine: "elsewhere",
          process: 1,
          state: "listening",
        },
        null,
        2,
      )}\n`;
      writeFileSync(listenerFileOf(worker), later);

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(readFileSync(listenerFileOf(worker), "utf8")).toBe(later);
    });

    it("keeps no file once the position is taken again in the same home during a receive", async () => {
      const { worker } = await team();
      // A later join of the position into this home keeps its state over this one's, at the same server, before
      // its own listener has kept anything; this listener's receive then fails, and it waits to ask again.
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) {
          writeFileSync(worker.file, readFileSync(worker.file, "utf8").replace('"generation": 1', '"generation": 2'));
          rmSync(listenerFileOf(worker), { force: true });
        }
        return { kind: "drop" };
      });
      const interrupt = new AbortController();
      let during: boolean | undefined;

      await worker.as(["listen"], {
        interrupt,
        onSleep: () => {
          during = existsSync(listenerFileOf(worker));
          interrupt.abort();
        },
      });

      // A promise kept now would tell the later session's hooks of a listener that is not its own.
      expect([during, existsSync(listenerFileOf(worker))]).toEqual([false, false]);
    });

    it("says once that the file could not be kept, and listens all the same", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      mkdirSync(listenerFileOf(worker));

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(lines(heard.stdout)).toHaveLength(1);
      expect(heard.stderr).toMatch(
        /^politburo: that this listener is running could not be kept beside the session's state \([A-Z]+\): it is tried again at each step, and until it is kept the hooks may tell the agent it ended, or not tell it when it does\.\n$/,
      );
    });

    it("tries the file again after a write that failed, so a passing fault leaves no promise to run out under it", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      mkdirSync(listenerFileOf(worker));
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) rmSync(listenerFileOf(worker), { recursive: true });
        return undefined;
      });

      const heard = await worker.as(["listen", "--once"]);

      expect(heard.exit).toBe(EXIT.ok);
      expect(listenerIn(worker)).toMatchObject({ until: START + LISTENER_REARM_MS });
      expect(heard.stderr.match(/could not be kept/g)).toHaveLength(1);
    });

    it("leaves another run's promise when its starter ended before it listened, which may be a later run's (#264)", async () => {
      const { worker } = await team();
      // A later run of this session, armed while this one loaded, has kept its promise.
      const later = {
        format: 1,
        server: server.url,
        workspace: "acme",
        position: worker.position,
        generation: 1,
        id: "a-later-run",
        until: START + 600_000,
        machine: thisMachine().name,
        process: process.pid,
        state: "listening",
      };
      writeFileSync(listenerFileOf(worker), `${JSON.stringify(later, null, 2)}\n`);
      const interrupt = new AbortController();
      interrupt.abort(STARTER_GONE);

      const heard = await worker.as(["listen"], { interrupt });

      expect(heard.exit).toBe(EXIT.ok);
      expect(listenerIn(worker)).toEqual(later);
    });

    it("replaces a promise another session left when its starter ended before it listened, since the hooks would not read it for this one (#264)", async () => {
      const { worker } = await team();
      // Left at this position's path by a session of another server, which the hooks do not read for this session.
      const another = {
        format: 1,
        server: "https://another.example",
        workspace: "acme",
        position: worker.position,
        generation: 1,
        id: "another-session",
        until: START + 600_000,
        machine: thisMachine().name,
        process: process.pid,
        state: "listening",
      };
      writeFileSync(listenerFileOf(worker), `${JSON.stringify(another, null, 2)}\n`);
      const interrupt = new AbortController();
      interrupt.abort(STARTER_GONE);

      const heard = await worker.as(["listen"], { interrupt });

      expect(heard.exit).toBe(EXIT.ok);
      expect(listenerIn(worker)).toMatchObject({
        server: server.url,
        until: START + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS,
        state: "listening",
      });
    });

    it("shortens its own longer promise when its starter ends while it listens, so a zombie is told as soon as one that had kept no promise (#264)", async () => {
      const { worker } = await team();
      const interrupt = new AbortController();
      let promisedAtReceive: unknown;
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) {
          // By its receive this run has promised the whole hold and more.
          promisedAtReceive = listenerIn(worker)?.until;
          interrupt.abort(STARTER_GONE);
        }
        return undefined;
      });

      const heard = await worker.as(["listen"], { interrupt });

      expect(heard.exit).toBe(EXIT.ok);
      expect(promisedAtReceive).toBeGreaterThan(START + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS);
      expect(listenerIn(worker)).toMatchObject({
        until: START + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS,
        state: "listening",
      });
    });

    it("keeps the promise a gone starter leaves when a line on standard error was lost while it listens, so the hooks tell the session (#293)", async () => {
      const { worker } = await team();
      const interrupt = new AbortController();
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) interrupt.abort(STDERR_LOST);
        return undefined;
      });

      const heard = await worker.as(["listen"], { interrupt });

      expect(heard.exit).toBe(EXIT.ok);
      expect(listenerIn(worker)).toMatchObject({
        until: START + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS,
        state: "listening",
      });
    });

    it("keeps a promise that it is listening when its starter ended before it listened and none was kept (#264)", async () => {
      const { worker } = await team();
      const interrupt = new AbortController();
      interrupt.abort(STARTER_GONE);

      const heard = await worker.as(["listen"], { interrupt });

      expect(heard.exit).toBe(EXIT.ok);
      expect(listenerIn(worker)).toMatchObject({
        until: START + CALL_TIMEOUT_DEFAULT + LISTENER_GRACE_MS,
        process: process.pid,
        state: "listening",
      });
    });

    it("keeps no promise once the session's state is gone, so a home a person cleared stays cleared", async () => {
      const { lead, worker } = await team();
      await send(lead, worker);
      const sessions = join(worker.home, "sessions");
      interceptions.push((seen) => {
        if (seen.path.endsWith("/receive")) rmSync(sessions, { recursive: true });
        return undefined;
      });

      await worker.as(["listen", "--once"]);

      expect(existsSync(sessions)).toBe(false);
    });
  });
});

// The search covers every byte every test above wrote to either stream, as
// the mail commands' does: first ids that are printed, so a search that
// finds nothing is not a search that could not find anything.
afterAll(() => {
  const everything = written.join("");
  expect(printedIds.size).toBeGreaterThan(3);
  for (const id of printedIds) expect(everything).toContain(id);
  expect(secrets.size).toBeGreaterThan(3);
  for (const secret of secrets) {
    expect(everything).not.toContain(secret);
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
});

describe("a re-apply that changes some charters, heard by two CLIs side by side (#207)", () => {
  /** Three teams of one lead each, and a worker the ops lead may direct. */
  const BEFORE = {
    topology: "build",
    teams: {
      payments: { lead: { role: "lead" } },
      search: { lead: { role: "lead" } },
      ops: { lead: { role: "lead" }, worker: { role: "worker" } },
    },
  };
  /** A worker each in payments and search, which changes both leads' charters and not the ops lead's. */
  const AFTER = {
    topology: "build",
    teams: {
      payments: { lead: { role: "lead" }, worker: { role: "worker" } },
      search: { lead: { role: "lead" }, worker: { role: "worker" } },
      ops: { lead: { role: "lead" }, worker: { role: "worker" } },
    },
  };

  /**
   * How the released CLI, 0.4.1, reads a receive's answer, copied from its
   * published build: strict, and blind to the charter header, which it
   * neither sends nor reads.
   */
  const RELEASED = z.strictObject({
    result: z.strictObject({
      notices: z.array(z.strictObject({ delivery: z.string(), message: z.string(), cursor: z.int() })),
      next: z.int(),
    }),
  });

  /** A receive as 0.4.1 makes it: its mailbox token, its cursor and wait, and no charter header. */
  async function releasedReceive(file: string): Promise<{ readonly answer: Response; readonly body: unknown }> {
    const state = stateIn(file);
    const answer = await fetch(`${server.url}/w/acme/v1/receive`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${state.mailboxToken.text}` },
      body: JSON.stringify({ topology: "build", after: state.cursor, wait: 30_000 }),
    });
    return { answer, body: await answer.json() };
  }

  it("tells the session of this CLI and fetches, serves 0.4.1's as before with its mail, and tells no one whose charter is the same", async () => {
    const world = server.world("acme");
    world.host.identity.signIn(ADA.person, "ada");
    const first = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: "apply-1", topology: "build", baseVersion: 0, document: BEFORE },
          ADA,
        ),
      ),
    );
    async function enrol(key: string, name: string): Promise<Session> {
      const position = first.positions.find((each) => each.key === key)?.id ?? "";
      const issued = issuedEnrolmentCodeAnswer.parse(
        resultOf(
          await world.post("issue_enrolment_code", { commandId: nextId("issue"), topology: "build", position }, ADA),
        ),
      );
      secrets.add(issued.code);
      const home = join(root, name);
      expect((await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: issued.code } })).exit).toBe(EXIT.ok);
      const file = join(home, "sessions", "acme", `${position}.json`);
      stateIn(file);
      printedIds.add(position);
      return { position, home, file, as: (argv, given) => cli(home, argv, given) };
    }
    const payments = await enrol("payments/lead", "payments");
    const search = await enrol("search/lead", "search");
    const ops = await enrol("ops/lead", "ops");
    const charterOf = (session: Session): unknown =>
      JSON.parse(readFileSync(join(session.home, "sessions", "acme", `${session.position}.charter.json`), "utf8"));
    const searchCharter = charterOf(search);
    const opsCharter = charterOf(ops);

    const second = await world.post(
      "apply_topology",
      { commandId: "apply-2", topology: "build", baseVersion: 1, document: AFTER },
      ADA,
    );
    expect(appliedTopologyAnswer.parse(resultOf(second)).version).toBe(2);
    // Mail for the two sessions that are not told, sent once the apply has committed.
    for (const session of [search, ops]) {
      const to = { kind: "position", position: session.position };
      const body = { commandId: nextId("send"), topology: "build", to, kind: "direct", body: "Carry on." };
      expect((await world.post("send", body, ADA)).status).toBe(200);
    }

    // This CLI's session whose charter changed is told, fetches and keeps the new one.
    const told = await payments.as(["listen", "--once"]);
    expect([told.exit, told.stderr]).toEqual([EXIT.ok, ""]);
    expect(told.stdout).toBe(
      "charter changed: the charter at topology version 2 is kept; read it with the charter command\n",
    );
    const read = await payments.as(["charter"]);
    expect(read.stdout).toContain("Role charter: lead in payments, topology build, version 2.");
    expect(read.stdout).toContain(
      "Whom you may direct: lead in payments (your own role and team), worker in payments.\n",
    );
    expect(callsTo("fetch_charter").map(({ headers }) => headers.authorization)).toEqual([
      `Bearer ${stateIn(payments.file).sessionToken}`,
    ]);

    // 0.4.1's session, whose charter changed too, reads its answer as it always has, with its mail in it.
    const heard = await releasedReceive(search.file);
    expect(heard.answer.status).toBe(200);
    const notices = RELEASED.parse(heard.body).result.notices;
    expect(notices).toHaveLength(1);
    expect(callsTo("fetch_charter")).toHaveLength(1);
    expect(charterOf(search)).toEqual(searchCharter);

    // This CLI's session whose charter is the same hears its mail and is not told.
    const unchanged = await ops.as(["listen", "--once"]);
    expect([unchanged.exit, unchanged.stderr]).toEqual([EXIT.ok, ""]);
    expect(lines(unchanged.stdout)).toEqual([
      { delivery: expect.any(String), message: expect.any(String), cursor: expect.any(Number) },
    ]);
    expect(unchanged.stdout).not.toContain("charter changed");
    expect(callsTo("fetch_charter")).toHaveLength(1);
    expect(charterOf(ops)).toEqual(opsCharter);
  }, 30_000);
});

describe("printing again what this session has not acked (#523)", () => {
  /** Runs `listen` until its first wait, which a run that printed nothing again reaches once its receive answers. */
  async function listenToFirstWait(session: Session): Promise<Ran> {
    const interrupt = new AbortController();
    return session.as(["listen"], { interrupt, onSleep: () => interrupt.abort() });
  }

  it("prints a notice again in a run a second after the run that printed it stopped, while this session had not acked it", async () => {
    const { lead, worker } = await team();
    const message = await send(lead, worker);
    const first = await worker.as(["listen", "--once"]);
    const receives = callsTo("receive").length;
    clock += 1_000;

    const again = await worker.as(["listen", "--once"]);

    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout).toBe(first.stdout);
    expect(lines(again.stdout).map((line) => line.message)).toEqual([message]);
    // It ended at the notice it printed again, with no receive.
    expect(callsTo("receive")).toHaveLength(receives);
    expect(bodyOf(callsTo("list_unacked").at(-1))).toEqual({
      topology: "build",
      after: 0,
      through: lines(first.stdout)[0]?.cursor,
    });
  });

  it("prints it no more in a run armed within ten minutes of its showing again, and again once they have passed", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    const first = await worker.as(["listen", "--once"]);
    clock += 1_000;
    await worker.as(["listen", "--once"]);
    const shownAgain = clock;

    clock = shownAgain + LISTENER_REARM_MS - 1;
    const within = await listenToFirstWait(worker);
    clock = shownAgain + LISTENER_REARM_MS;
    const past = await worker.as(["listen", "--once"]);

    expect([within.exit, within.stdout]).toEqual([EXIT.ok, ""]);
    expect([past.exit, past.stdout]).toEqual([EXIT.ok, first.stdout]);
  });

  it("prints a notice no more once a session acked receipt of it", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    const first = await worker.as(["listen", "--once"]);
    const delivery = lines(first.stdout)[0]?.delivery ?? "";
    const acked = await worker.as(["ack", delivery]);
    expect(acked.exit).toBe(EXIT.ok);
    clock += 1_000;

    const again = await listenToFirstWait(worker);

    expect([again.exit, again.stdout]).toEqual([EXIT.ok, ""]);
  });

  it("lists nothing for a session whose cursor has not moved", async () => {
    const { worker } = await team();

    const heard = await listenToFirstWait(worker);

    expect([heard.exit, heard.stdout]).toEqual([EXIT.ok, ""]);
    expect(callsTo("list_unacked")).toHaveLength(0);
  });

  it("reads every page the server lists, each after the last one's cursor", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    await worker.as(["listen", "--once"]);
    const pages = [
      { notices: [{ delivery: "delivery-a", message: "message-a", cursor: 1 }], next: 1, more: true },
      { notices: [{ delivery: "delivery-b", message: "message-b", cursor: 1 }], next: 1, more: false },
    ];
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/list_unacked")) return undefined;
      const page = pages.shift();
      return page === undefined ? undefined : { kind: "answer", status: 200, body: JSON.stringify({ result: page }) };
    });
    const from = server.seen.length;
    clock += 1_000;

    const again = await worker.as(["listen", "--once"]);

    expect(again.stdout).toBe("delivery-a message-a 1\ndelivery-b message-b 1\n");
    expect(callsTo("list_unacked", from).map((seen) => bodyOf(seen).after)).toEqual([0, 1]);
  });

  it("prints nothing again from a server with no route for the list, and goes on to receive", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    await worker.as(["listen", "--once"]);
    interceptions.push(answering("list_unacked", 404, { code: "route_unknown" }));
    const receives = callsTo("receive").length;
    clock += 1_000;

    const again = await listenToFirstWait(worker);

    expect([again.exit, again.stdout, again.stderr.includes("route_unknown")]).toEqual([EXIT.ok, "", false]);
    expect(callsTo("receive").length).toBe(receives + 1);
  });

  it("keeps the times it printed notices again when a server has no route for the list, so a later list holds them to their window", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    await worker.as(["listen", "--once"]);
    clock += 1_000;
    await worker.as(["listen", "--once"]);
    const shownAgain = clock;
    interceptions.push(answering("list_unacked", 404, { code: "route_unknown" }));
    clock += 1_000;
    await listenToFirstWait(worker);
    interceptions.length = 0;
    clock = shownAgain + LISTENER_REARM_MS - 1;

    const within = await listenToFirstWait(worker);

    expect([within.exit, within.stdout]).toEqual([EXIT.ok, ""]);
  });

  it("receives new mail while the list of what this session has not acked keeps failing, saying each failure (#523)", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    await worker.as(["listen", "--once"]);
    interceptions.push(answering("list_unacked", 500, { code: "internal" }, Number.POSITIVE_INFINITY));
    const message = await send(lead, worker, "Ship the changelog.");
    clock += 1_000;
    const interrupt = new AbortController();

    // Stopped at its fifth wait, so a run that only ever asks for the list ends.
    const heard = await worker.as(["listen", "--once"], {
      interrupt,
      onSleep: (waits) => {
        if (waits.length >= 5) interrupt.abort();
      },
    });

    expect(lines(heard.stdout).map((line) => line.message)).toEqual([message]);
    expect(heard.stderr).toContain("the server failed");
  });

  it("prints a notice held back by its window once the window has passed, however long a plain listen runs, and once", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    const first = await worker.as(["listen", "--once"]);
    clock += 1_000;
    await worker.as(["listen", "--once"]);
    clock += 1_000;
    const interrupt = new AbortController();
    let receives = 0;
    // Each receive holds a minute; stopped well after the window, so a notice printed twice would show.
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      receives += 1;
      clock += 60_000;
      if (receives * 60_000 > 3 * LISTENER_REARM_MS) interrupt.abort();
      return undefined;
    });

    const heard = await worker.as(["listen"], { interrupt });

    expect([heard.exit, heard.stdout]).toEqual([EXIT.ok, first.stdout]);
  });

  it("prints no notice twice in one run, though its window ends while the run waits for another's", async () => {
    const { lead, worker } = await team();
    await send(lead, worker, "First.");
    await send(lead, worker, "Second.");
    const first = await worker.as(["listen", "--once"]);
    const [one, two] = lines(first.stdout);
    // The second alone is shown again, so the next run finds the first due and the second within its window.
    interceptions.push((seen) =>
      seen.path.endsWith("/list_unacked")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({ result: { notices: [two], next: two?.cursor, more: false } }),
          }
        : undefined,
    );
    clock += 1_000;
    await worker.as(["listen", "--once"]);
    interceptions.length = 0;
    clock += 1_000;
    const interrupt = new AbortController();
    let receives = 0;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      receives += 1;
      clock += 60_000;
      if (receives * 60_000 > 3 * LISTENER_REARM_MS) interrupt.abort();
      return undefined;
    });

    const heard = await worker.as(["listen"], { interrupt });

    expect(lines(heard.stdout).map((line) => line.delivery)).toEqual([one?.delivery, two?.delivery]);
  });

  it("prints no return twice in one run that received it, when the run catches up again after a window", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    const first = await worker.as(["listen", "--once"]);
    const cursor = lines(first.stdout)[0]?.cursor ?? 0;
    clock += 1_000;
    await worker.as(["listen", "--once"]);
    clock += 1_000;
    const returned = { delivery: "delivery-r", message: "message-r", cursor: cursor + 1 };
    const interrupt = new AbortController();
    let receives = 0;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      receives += 1;
      clock += 60_000;
      if (receives * 60_000 > 3 * LISTENER_REARM_MS) interrupt.abort();
      if (receives !== 1) return undefined;
      const result = { notices: [], returns: [returned], next: cursor + 1 };
      return { kind: "answer", status: 200, body: JSON.stringify({ result }) };
    });

    const heard = await worker.as(["listen"], { interrupt });

    const printed = heard.stdout.split("\n").filter((line) => line !== "");
    expect(printed.filter((line) => line.startsWith("returned: delivery-r "))).toHaveLength(1);
    expect(printed.at(-1)).toBe(first.stdout.trimEnd());
  });

  it("ends with a fault, its cursor not moved, when a return it printed cannot be kept to print again", async () => {
    const { worker } = await team();
    const returned = { delivery: "delivery-r", message: "message-r", cursor: 1 };
    interceptions.push((seen) =>
      seen.path.endsWith("/receive")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({ result: { notices: [], returns: [returned], next: 1 } }),
          }
        : undefined,
    );
    mkdirSync(join(worker.home, "sessions", "acme", `${worker.position}.shown.json`));

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(heard.stdout).toMatch(/^returned: delivery-r message-r 1: /);
    expect(heard.stderr).toMatch(
      /^politburo: a return printed could not be kept in the session's state \([A-Z]+\)\. Run listen again, or /,
    );
    expect(stateIn(worker.file).cursor).toBe(0);
  });

  it("ends with a fault, not a stop, when the session's state cannot be read as a return it printed is kept", async () => {
    const { worker } = await team();
    const returned = { delivery: "delivery-r", message: "message-r", cursor: 1 };
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      // Damaged while the return was on its way: no later session replaced this one.
      writeFileSync(worker.file, "not a state\n");
      return {
        kind: "answer",
        status: 200,
        body: JSON.stringify({ result: { notices: [], returns: [returned], next: 1 } }),
      };
    });

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.fault);
    expect(heard.stdout).toMatch(/^returned: delivery-r message-r 1: /);
    expect(heard.stderr).toMatch(
      /^politburo: a return printed could not be kept in the session's state \(state_unreadable\)\. Run listen again, or /,
    );
    expect(readFileSync(worker.file, "utf8")).toBe("not a state\n");
  });

  it("stops when a later session replaced this one as a return it printed is kept", async () => {
    const { worker } = await team();
    const returned = { delivery: "delivery-r", message: "message-r", cursor: 1 };
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      writeFileSync(worker.file, readFileSync(worker.file, "utf8").replace('"generation": 1', '"generation": 2'));
      return {
        kind: "answer",
        status: 200,
        body: JSON.stringify({ result: { notices: [], returns: [returned], next: 1 } }),
      };
    });

    const heard = await worker.as(["listen", "--once"]);

    expect(heard.exit).toBe(EXIT.stop);
    expect(heard.stdout).toMatch(/^returned: delivery-r message-r 1: /);
    expect(heard.stderr).toMatch(/this session must stop \(session_replaced\)/);
    expect(stateIn(worker.file).cursor).toBe(0);
  });

  it("receives a return this run printed at its catch-up, past the cursor kept, without printing it again", async () => {
    const { worker } = await team();
    const returned = { delivery: "delivery-r", message: "message-r", cursor: 1 };
    const answer = {
      kind: "answer",
      status: 200,
      body: JSON.stringify({ result: { notices: [], returns: [returned], next: 1 } }),
    } as const;
    // Kept to print again, but its cursor not kept: a run stopped between the two.
    interceptions.push((seen) => (seen.path.endsWith("/receive") && bodyOf(seen).after === 0 ? answer : undefined));
    await worker.as(["listen", "--once"]);
    writeFileSync(worker.file, readFileSync(worker.file, "utf8").replace(/"cursor": 1\b/, '"cursor": 0'));
    expect(stateIn(worker.file).cursor).toBe(0);
    clock += LISTENER_REARM_MS;

    const heard = await listenToFirstWait(worker);

    expect(heard.exit).toBe(EXIT.ok);
    expect(heard.stdout.match(/^returned: delivery-r /gm)).toHaveLength(1);
    expect(stateIn(worker.file).cursor).toBe(1);
  });

  it("prints a notice again once the clock has gone back past its showing, so the window holds nothing for ever", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    const first = await worker.as(["listen", "--once"]);
    clock += 1_000;
    await worker.as(["listen", "--once"]);
    clock -= 2_000;

    const again = await listenToFirstWait(worker);

    expect([again.exit, again.stdout]).toEqual([EXIT.ok, first.stdout]);
  });

  it("asks for a new mailbox token when the list is refused for the one it holds, and lists again with it", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    const first = await worker.as(["listen", "--once"]);
    interceptions.push(answering("list_unacked", 401, { code: "mailbox_token_invalid" }));
    const issued = callsTo("issue_mailbox_token").length;
    clock += 1_000;

    const again = await worker.as(["listen", "--once"]);

    expect([again.exit, again.stdout]).toEqual([EXIT.ok, first.stdout]);
    expect(callsTo("issue_mailbox_token")).toHaveLength(issued + 1);
    expect(callsTo("list_unacked")).toHaveLength(2);
  });

  it("says a drain told in the list's answer before the mail it prints again", async () => {
    const { lead, worker } = await team();
    await send(lead, worker);
    await worker.as(["listen", "--once"]);
    interceptions.push((seen) =>
      seen.path.endsWith("/list_unacked")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: { notices: [{ delivery: "delivery-a", message: "message-a", cursor: 1 }], next: 1, more: false },
            }),
            headers: { [DRAIN_HEADER]: DRAIN_TOLD },
          }
        : undefined,
    );
    clock += 1_000;

    const again = await worker.as(["listen", "--once"]);

    expect(again.stdout).toBe(`${DRAINING_PLAIN}\ndelivery-a message-a 1\n`);
  });

  // A draining session's read --ack acks nothing, so the list gives the notice at every arming: the window is what
  // keeps a session that arms --once after each line from being shown it at once, again and again.
  it("ends a --once run on a draining session's unacked notice only once in the window, whatever the list gives", async () => {
    const { worker } = await team();
    let receives = 0;
    interceptions.push((seen) => {
      const drain = { [DRAIN_HEADER]: DRAIN_TOLD };
      if (seen.path.endsWith("/list_unacked")) {
        const page = { notices: [{ delivery: "delivery-a", message: "message-a", cursor: 1 }], next: 1, more: false };
        return { kind: "answer", status: 200, body: JSON.stringify({ result: page }), headers: drain };
      }
      if (!seen.path.endsWith("/receive")) return undefined;
      receives += 1;
      const notices = receives === 1 ? [{ delivery: "delivery-a", message: "message-a", cursor: 1 }] : [];
      return { kind: "answer", status: 200, body: JSON.stringify({ result: { notices, next: 1 } }), headers: drain };
    });
    const first = await worker.as(["listen", "--once"]);
    clock += 1_000;
    const again = await worker.as(["listen", "--once"]);
    clock += 1_000;

    const within = await listenToFirstWait(worker);

    expect([first.stdout, again.stdout]).toEqual([
      `${DRAINING_PLAIN}\ndelivery-a message-a 1\n`,
      `${DRAINING_PLAIN}\ndelivery-a message-a 1\n`,
    ]);
    expect([within.exit, within.stdout]).toEqual([EXIT.ok, `${DRAINING_PLAIN}\n`]);
  });

  it("prints no more a return fetch-return fetched before any listener printed it", async () => {
    const { worker } = await team();
    interceptions.push((seen) =>
      seen.path.endsWith("/fetch_return")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                delivery: "delivery-r",
                message: "message-r",
                recipient: "someone",
                kind: "direct",
                sentAt: 1,
                returnedAt: 2,
                reason: "unbound",
                body: "Ship it.",
              },
            }),
          }
        : undefined,
    );
    const fetched = await worker.as(["fetch-return", "delivery-r"]);
    let receives = 0;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      receives += 1;
      const returns = receives === 1 ? [{ delivery: "delivery-r", message: "message-r", cursor: 1 }] : [];
      return { kind: "answer", status: 200, body: JSON.stringify({ result: { notices: [], returns, next: 1 } }) };
    });
    const first = await worker.as(["listen", "--once"]);
    clock += 1_000;

    const again = await listenToFirstWait(worker);

    expect(fetched.exit).toBe(EXIT.ok);
    expect(first.stdout).toMatch(/^returned: delivery-r message-r 1: /);
    expect([again.exit, again.stdout]).toEqual([EXIT.ok, ""]);
  });

  it("prints a return again in the next run, under the same window, until fetch-return fetches it", async () => {
    const { worker } = await team();
    const returned = { delivery: "delivery-r", message: "message-r", cursor: 1 };
    let receives = 0;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      receives += 1;
      return receives === 1
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({ result: { notices: [], returns: [returned], next: 1 } }),
          }
        : undefined;
    });
    const first = await worker.as(["listen", "--once"]);
    clock += 1_000;
    const again = await worker.as(["listen", "--once"]);
    clock += 1_000;
    const within = await listenToFirstWait(worker);
    interceptions.push((seen) =>
      seen.path.endsWith("/fetch_return")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                delivery: "delivery-r",
                message: "message-r",
                recipient: "someone",
                kind: "direct",
                sentAt: 1,
                returnedAt: 2,
                reason: "unbound",
                body: "Ship it.",
              },
            }),
          }
        : undefined,
    );
    const fetched = await worker.as(["fetch-return", "delivery-r"]);
    clock += LISTENER_REARM_MS;
    const after = await listenToFirstWait(worker);

    expect(first.stdout).toMatch(/^returned: delivery-r message-r 1: /);
    expect([again.exit, again.stdout]).toEqual([EXIT.ok, first.stdout]);
    expect(within.stdout).toBe("");
    expect(fetched.exit).toBe(EXIT.ok);
    expect(after.stdout).toBe("");
  });
});
