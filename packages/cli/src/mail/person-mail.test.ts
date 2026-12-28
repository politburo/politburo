import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer, REFUSALS } from "@politburo/core";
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
import { PERSON_SENTENCES, REFUSAL_SENTENCES } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";

// A person's own mail: `send`, `inbox`, `read` and `ack` with `--as-person`,
// the owner token and a topology, run in-process against the core over real
// HTTP on the loopback, with the fake host behind it. The loopback server
// passes the owner token to the fake identity, where each test signs it in.
// A session for the other side enrols with `politburo enrol` into a state
// folder of its own.

/** Ada's owner token: as long as a deployed host requires, 32 bytes or more. */
const ADA_TOKEN = "ada-owner-token-for-mail-tests-only-4b7e1c9d2a";
/** A token no one signed in. */
const STRANGER_TOKEN = "stranger-owner-token-for-mail-tests-6e2a9f0b31";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

// Every byte the commands wrote, across every test in this file, every secret
// they were given or kept, and ids that are printed, for the search at the end.
const written: string[] = [];
const secrets = new Set<string>([ADA_TOKEN, STRANGER_TOKEN]);
const printedIds = new Set<string>();

let server: LoopbackServer;
let root: string;
let interceptions: ((seen: SeenRequest, count: number) => Interception | undefined)[];

beforeEach(async () => {
  interceptions = [];
  server = await loopbackServer({
    intercept: (seen, count) => interceptions.map((intercept) => intercept(seen, count)).find(Boolean),
  });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  root = mkdtempSync(join(tmpdir(), "politburo-person-mail-"));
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
  readonly stdinRead: boolean;
  /** The command ids the command made. */
  readonly made: readonly string[];
};

type Given = {
  /** The state folder; a person's commands get one of their own, which they must leave untouched. */
  readonly home?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  readonly stdinIsTerminal?: boolean;
  /** Standard output takes nothing written with `print`, its reader gone or its disk full. */
  readonly outputClosed?: true;
};

/** The folder a person's commands are given as `POLITBURO_HOME`, which nothing may create. */
const personHome = (): string => join(root, "person");

/** Runs the CLI in-process with the arguments, environment and standard input given. */
async function cli(argv: readonly string[], given: Given = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  let stdinRead = false;
  const made: string[] = [];
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: given.home ?? personHome(),
      ...given.env,
    },
    stdinIsTerminal: given.stdinIsTerminal ?? false,
    stdin: () => {
      stdinRead = true;
      return Promise.resolve(new TextEncoder().encode(given.stdin ?? ""));
    },
    stdout: (text) => {
      stdout += text;
      written.push(text);
    },
    print: (text) => {
      if (given.outputClosed === true) return Promise.resolve({ unwritten: "EPIPE" });
      io.stdout(text);
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => 10_000,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => {
      const id = nextId("command");
      made.push(id);
      return id;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr, stdinRead, made };
}

/** The environment of a person acting as Ada in topology `build`. */
const ADA = { POLITBURO_OWNER_TOKEN: ADA_TOKEN, POLITBURO_TOPOLOGY: "build" } as const;

/** Runs a command as Ada, with `--as-person`, her token and the topology in the environment. */
function asAda(argv: readonly string[], given: Given = {}): Promise<Ran> {
  const [command = "", ...rest] = argv;
  return cli([command, "--as-person", ...rest], { ...given, env: { ...ADA, ...given.env } });
}

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

function callsTo(operation: string, from = 0): readonly SeenRequest[] {
  return server.seen.slice(from).filter((seen) => seen.path === `/w/acme/v1/${operation}`);
}

function bodyOf(seen: SeenRequest | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(seen?.body ?? "null");
  if (typeof value !== "object" || value === null) throw new Error("Not an object");
  return Object.fromEntries(Object.entries(value));
}

/** A session enrolled by `politburo enrol`, and a way to run commands as it. */
type Session = {
  readonly position: string;
  readonly home: string;
  readonly token: string;
  readonly as: (argv: readonly string[], given?: Given) => Promise<Ran>;
};

/**
 * Topology `build` applied by Ada, who is so its first owner, and the
 * worker's position, with a way to enrol a session for it.
 */
async function workspace() {
  const world = server.world("acme");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: nextId("apply"), topology: "build", baseVersion: 0, document: TEAM },
        { person: ADA_TOKEN },
      ),
    ),
  );
  const worker = applied.positions.find((position) => position.key === "payments/worker")?.id ?? "";
  printedIds.add(worker);
  const enrol = async (name = "worker"): Promise<Session> => {
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: nextId("issue"), topology: "build", position: worker },
          { person: ADA_TOKEN },
        ),
      ),
    );
    secrets.add(issued.code);
    const home = join(root, name);
    const enrolled = await cli(["enrol"], { home, env: { POLITBURO_ENROLMENT_CODE: issued.code } });
    expect(enrolled.exit).toBe(EXIT.ok);
    const token = tokensIn(join(home, "sessions", "acme", `${worker}.json`))[0] ?? "";
    return { position: worker, home, token, as: (argv, given) => cli(argv, { ...given, home }) };
  };
  return { world, worker, enrol };
}

/** The session and mailbox tokens kept in a state file, noted for the search. */
function tokensIn(file: string): readonly string[] {
  const state: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    typeof state !== "object" ||
    state === null ||
    !("sessionToken" in state) ||
    typeof state.sessionToken !== "string" ||
    !("mailboxToken" in state) ||
    typeof state.mailboxToken !== "object" ||
    state.mailboxToken === null ||
    !("text" in state.mailboxToken) ||
    typeof state.mailboxToken.text !== "string"
  ) {
    throw new Error("Not state");
  }
  secrets.add(state.sessionToken);
  secrets.add(state.mailboxToken.text);
  return [state.sessionToken, state.mailboxToken.text];
}

/** Sends a message to the owners from the worker's session with `politburo send`, and gives its id. */
async function mailForAda(session: Session, body = "Blocked on the release key."): Promise<string> {
  const ran = await session.as(["send", "--to-owners", "--kind", "inform", "--body", body]);
  expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  const message = ran.stdout.trimEnd();
  printedIds.add(message);
  return message;
}

/** Ada's inbox lines, each split into delivery, message and cursor. */
function linesOf(stdout: string): readonly (readonly string[])[] {
  return stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split(" "));
}

describe("send --as-person", () => {
  it("sends from the person the owner token names, in the topology named, and prints the message id", async () => {
    const { world, worker } = await workspace();

    const ran = await asAda(["send", "--to", worker, "--body", "Ship the release notes."]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const [call] = callsTo("send");
    expect(call?.headers.authorization).toBe(`Owner ${ADA_TOKEN}`);
    expect(bodyOf(call)).toEqual({
      commandId: ran.made[0],
      topology: "build",
      to: { kind: "position", position: worker },
      kind: "direct",
      body: "Ship the release notes.",
    });
    const [stored] = (await world.log()).filter((event) => event.type === "MessageStored");
    expect(stored?.payload).toMatchObject({ sender: { kind: "person", person: "ada" } });
    expect(ran.stdout).toBe(`${stored?.stream.id}\n`);
    printedIds.add(stored?.stream.id ?? "");
  });

  it("sends to one session of a position with --session, as a session's send does (#360)", async () => {
    const { world, worker, enrol } = await workspace();
    await enrol();

    const ran = await asAda(["send", "--to", worker, "--session", "1", "--body", "For this session alone."]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(bodyOf(callsTo("send")[0]).to).toEqual({ kind: "session", position: worker, generation: 1 });
    const [stored] = (await world.log()).filter((event) => event.type === "MessageStored");
    expect(stored?.payload).toMatchObject({ sender: { kind: "person", person: "ada" } });
    printedIds.add(stored?.stream.id ?? "");
  });

  it("takes the topology from --topology over POLITBURO_TOPOLOGY", async () => {
    const { worker } = await workspace();

    const ran = await asAda(["send", "--to", worker, "--body", "x", "--topology", "build"], {
      env: { POLITBURO_TOPOLOGY: "elsewhere" },
    });

    expect(ran.exit).toBe(EXIT.ok);
    expect(bodyOf(callsTo("send")[0]).topology).toBe("build");
  });

  it("acts as the session, not the person, when an owner token is in the environment without --as-person", async () => {
    const { world, enrol } = await workspace();
    const session = await enrol();
    const before = server.seen.length;

    const ran = await session.as(["send", "--to-owners", "--kind", "inform", "--body", "x"], { env: ADA });

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(callsTo("send", before)[0]?.headers.authorization).toBe(`Bearer ${session.token}`);
    const [stored] = (await world.log()).filter((event) => event.type === "MessageStored");
    expect(stored?.payload).toMatchObject({ sender: { kind: "position", position: session.position } });
  });

  it("reads the owner token from standard input when the variable is unset, with the body from --body", async () => {
    const { worker } = await workspace();

    const ran = await cli(["send", "--as-person", "--to", worker, "--body", "x"], {
      env: { POLITBURO_TOPOLOGY: "build" },
      stdin: `${ADA_TOKEN}\n`,
    });

    expect([ran.exit, ran.stdinRead]).toEqual([EXIT.ok, true]);
    expect(callsTo("send")[0]?.headers.authorization).toBe(`Owner ${ADA_TOKEN}`);
  });

  it("is a usage error, reading nothing and calling nothing, with the token and the body both on standard input", async () => {
    const { worker } = await workspace();
    const before = server.seen.length;

    const ran = await cli(["send", "--as-person", "--to", worker], {
      env: { POLITBURO_TOPOLOGY: "build" },
      stdin: `${ADA_TOKEN}\nthe body\n`,
    });

    expect([ran.exit, ran.stdout, ran.stdinRead, server.seen.length - before]).toEqual([EXIT.usage, "", false, 0]);
    expect(ran.stderr).toBe(
      "politburo: Standard input carries the owner token or person token when POLITBURO_OWNER_TOKEN is unset: give the body by --body or --body-file.\n",
    );
  });

  it("is a usage error, calling nothing, for --session beside a key, and names positions --as-person", async () => {
    await workspace();
    const before = server.seen.length;

    const ran = await asAda(["send", "--to", "payments/worker", "--session", "1", "--body", "x"]);

    expect([ran.exit, ran.stdout, server.seen.length - before]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toBe(
      "politburo: --session goes with the position's id in --to, not its key: a key removed and added back names a new position, whose first session is generation 1 again. Give the id and the generation from the same line: read's from: line for a reply, or a line of positions --as-person.\n",
    );
  });

  it("says there is no body, not that standard input carries the token, when standard input is a terminal", async () => {
    const ran = await cli(["send", "--as-person", "--to", "p-1"], {
      env: { POLITBURO_TOPOLOGY: "build" },
      stdinIsTerminal: true,
    });

    expect([ran.exit, ran.stdinRead, server.seen.length]).toEqual([EXIT.usage, false, 0]);
    expect(ran.stderr).toBe("politburo: No body: give it by --body, --body-file or standard input.\n");
  });

  it("reads the body from standard input when the token is in the environment", async () => {
    const { worker } = await workspace();

    const ran = await asAda(["send", "--to", worker], { stdin: "From standard input.\n" });

    expect([ran.exit, ran.stdinRead]).toEqual([EXIT.ok, true]);
    expect(bodyOf(callsTo("send")[0]).body).toBe("From standard input.\n");
  });

  it("is refused, with a person's sentence, for a send to the owners, since no grant reaches people from a person", async () => {
    await workspace();

    const ran = await asAda(["send", "--to-owners", "--body", "x"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(
      `politburo: refused: send_not_authorised {"grantKind":"message"}\n${PERSON_SENTENCES.send_not_authorised}\n`,
    );
  });

  it("says after a fault that a re-run may send twice, since each run is a new command id", async () => {
    const { worker } = await workspace();
    interceptions.push(() => ({ kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) }));

    const ran = await asAda(["send", "--to", worker, "--body", "x"]);

    expect([ran.exit, ran.made.length]).toEqual([EXIT.fault, 1]);
    expect(new Set(callsTo("send").map((call) => bodyOf(call).commandId)).size).toBe(1);
    expect(ran.stderr).toBe(
      "politburo: the server failed: the server answered 500 fault. The message may have been stored: running send again sends it under a new command id, so check with the recipient first. If every call fails like this, see 'When every call fails' in Politburo's README: https://github.com/politburo/politburo#when-every-call-fails\n",
    );
  });

  it("ends a network failure's line without the README's section, since the host did not answer (#222)", async () => {
    const { worker } = await workspace();
    interceptions.push(() => ({ kind: "drop" }));

    const ran = await asAda(["send", "--to", worker, "--body", "x"]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stderr).toMatch(/check with the recipient first\.\n$/);
    expect(ran.stderr).not.toContain("When every call fails");
  });
});

describe("inbox --as-person", () => {
  it("lists the person's mail from cursor 0, and says the cursor to pass next", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    const first = await mailForAda(session, "One.");
    const second = await mailForAda(session, "Two.");

    const ran = await asAda(["inbox"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(bodyOf(callsTo("receive")[0])).toEqual({ topology: "build", after: 0 });
    expect(callsTo("receive")[0]?.headers.authorization).toBe(`Owner ${ADA_TOKEN}`);
    const lines = linesOf(ran.stdout);
    expect(lines.map((line) => line[1])).toEqual([first, second]);
    const next = lines.at(-1)?.[2] ?? "";
    expect(ran.stderr).toBe(
      `politburo: next cursor ${next}: run inbox --as-person --after ${next} to list only mail that comes after this.\n`,
    );
    for (const line of lines) printedIds.add(line[0] ?? "");
  });

  it("lists only what came after --after", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    await mailForAda(session, "One.");
    const listed = await asAda(["inbox"]);
    const next = linesOf(listed.stdout).at(-1)?.[2] ?? "";

    const nothing = await asAda(["inbox", "--after", next]);
    const later = await mailForAda(session, "Two.");
    const newer = await asAda(["inbox", "--after", next]);

    expect([nothing.exit, nothing.stdout]).toEqual([EXIT.ok, ""]);
    expect(nothing.stderr).toContain(`next cursor ${next}:`);
    expect(linesOf(newer.stdout).map((line) => line[1])).toEqual([later]);
    expect(bodyOf(callsTo("receive").at(-2)).after).toBe(Number(next));
  });

  it("prints the notices, the next cursor and whether more may wait as JSON with --json, and nothing on standard error", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    const message = await mailForAda(session);

    const ran = await asAda(["inbox", "--json"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const printed: unknown = JSON.parse(ran.stdout);
    expect(printed).toEqual({
      notices: [{ delivery: expect.any(String), message, cursor: expect.any(Number) }],
      returns: [],
      next: expect.any(Number),
      more: false,
    });
  });

  it("keeps nothing on disk: the state folder it is given is never made", async () => {
    const { enrol, worker } = await workspace();
    const session = await enrol();
    await mailForAda(session);

    const listed = await asAda(["inbox"]);
    const delivery = linesOf(listed.stdout)[0]?.[0] ?? "";
    await asAda(["read", delivery]);
    await asAda(["ack", delivery]);
    await asAda(["send", "--to", worker, "--body", "x"]);

    expect(existsSync(personHome())).toBe(false);
    expect(existsSync(join(root, "user-home"))).toBe(false);
  });

  it.each([["--advance"], ["--all"], ["--unread"]])("is a usage error with %s, calling nothing", async (flag) => {
    const ran = await asAda(["inbox", flag]);

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toBe(
      "politburo: --advance, --all and --unread are a session's, which keeps a cursor and acks: a person keeps none, and lists from --after, 0 when absent.\n",
    );
  });

  it.each([
    ["--after=-1"],
    ["--after=1.5"],
    ["--after=1e3"],
    ["--after=0x10"],
    ["--after= 7"],
    ["--after="],
    ["--after=9007199254740992"],
  ])("is a usage error, repeating nothing, for %s", async (given) => {
    const ran = await asAda(["inbox", given]);

    expect([ran.exit, server.seen.length]).toEqual([EXIT.usage, 0]);
    expect(ran.stderr).toBe("politburo: --after takes a cursor: a whole number of 0 or more, as inbox prints.\n");
  });

  it("takes the largest cursor a number holds exactly", async () => {
    await workspace();

    const ran = await asAda(["inbox", "--after", String(Number.MAX_SAFE_INTEGER)]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(bodyOf(callsTo("receive")[0]).after).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("is a usage error with --after for a session, which lists from its saved cursor", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    const before = server.seen.length;

    const ran = await session.as(["inbox", "--after", "0"]);

    expect([ran.exit, server.seen.length - before]).toEqual([EXIT.usage, 0]);
    expect(ran.stderr).toBe(
      "politburo: --after is for --as-person: a session lists from its saved cursor, or from the start with --all.\n",
    );
  });

  it("is refused as mailbox_unknown, with a person's sentence, in a topology where they hold no role", async () => {
    await workspace();

    const ran = await asAda(["inbox", "--topology", "elsewhere"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(`politburo: refused: mailbox_unknown\n${PERSON_SENTENCES.mailbox_unknown}\n`);
  });
});

describe("read --as-person", () => {
  it("prints a message a session sent to the owners: its kind, sender and body", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    await mailForAda(session, "Blocked on the release key.");
    const delivery = linesOf((await asAda(["inbox"])).stdout)[0]?.[0] ?? "";
    const before = server.seen.length;

    const ran = await asAda(["read", delivery]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      `kind: inform\nfrom: payments/worker (position ${session.position}, generation 1)\n\nBlocked on the release key.`,
    );
    const [call] = callsTo("fetch", before);
    expect([call?.headers.authorization, bodyOf(call)]).toEqual([
      `Owner ${ADA_TOKEN}`,
      { topology: "build", delivery },
    ]);
  });

  it("with --ack, prints the message and then acks its receipt as the person", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    await mailForAda(session, "Blocked on the release key.");
    const delivery = linesOf((await asAda(["inbox"])).stdout)[0]?.[0] ?? "";
    const before = server.seen.length;

    const ran = await asAda(["read", delivery, "--ack"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain("\n\nBlocked on the release key.");
    const [call] = callsTo("ack_receipt", before);
    expect([call?.headers.authorization, bodyOf(call)]).toEqual([
      `Owner ${ADA_TOKEN}`,
      { commandId: expect.any(String), topology: "build", delivery },
    ]);
    expect((await asAda(["ack", delivery])).stderr).toContain("delivery_receipt_already_acked");
  });

  it("escapes control characters in the body wherever the output goes, as a session's read does", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    await mailForAda(session, "Look\u001b[2J here.");
    const delivery = linesOf((await asAda(["inbox"])).stdout)[0]?.[0] ?? "";

    const piped = await asAda(["read", delivery]);
    const json = await asAda(["read", delivery, "--json"]);

    expect(piped.stdout.endsWith("Look\\x1b[2J here.")).toBe(true);
    expect(piped.stderr).toBe(
      "\npolitburo: the body holds 1 character that does not show as sent, printed as escapes; read --as-person --json gives the text exactly.\n",
    );
    expect(json.stdout).toContain("Look\\u001b[2J here.");
    expect(json.stderr).toBe("");
  });

  it("is refused as delivery_unknown, with a person's sentence, for a delivery not in their mailbox", async () => {
    await workspace();

    const ran = await asAda(["read", "d-1"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(`politburo: refused: delivery_unknown\n${PERSON_SENTENCES.delivery_unknown}\n`);
  });
});

describe("ack --as-person", () => {
  it("acks receipt, then processing, as the person, each under a command id of its own", async () => {
    const { world, enrol } = await workspace();
    const session = await enrol();
    await mailForAda(session);
    const delivery = linesOf((await asAda(["inbox"])).stdout)[0]?.[0] ?? "";
    const before = server.seen.length;

    const receipt = await asAda(["ack", delivery]);
    const processed = await asAda(["ack", delivery, "--done"]);

    expect([receipt.exit, receipt.stdout]).toEqual([EXIT.ok, `Acked receipt of ${delivery}.\n`]);
    expect([processed.exit, processed.stdout]).toEqual([EXIT.ok, `Acked ${delivery} as done.\n`]);
    const [first] = callsTo("ack_receipt", before);
    const [second] = callsTo("ack_processing", before);
    expect([first?.headers.authorization, bodyOf(first)]).toEqual([
      `Owner ${ADA_TOKEN}`,
      { commandId: receipt.made[0], topology: "build", delivery },
    ]);
    // `finished`, for a server from before #296, which requires an outcome.
    expect(bodyOf(second)).toEqual({ commandId: processed.made[0], topology: "build", delivery, outcome: "finished" });
    const acks = (await world.log()).filter(
      (event) => event.type === "ReceiptAcked" || event.type === "ProcessingAcked",
    );
    expect(acks.map((event) => event.assertedBy)).toEqual([
      { kind: "person", id: "ada" },
      { kind: "person", id: "ada" },
    ]);
  });

  it("is refused as delivery_receipt_not_acked, with a person's sentence, for done before receipt", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    await mailForAda(session);
    const delivery = linesOf((await asAda(["inbox"])).stdout)[0]?.[0] ?? "";

    const ran = await asAda(["ack", delivery, "--done"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(
      `politburo: refused: delivery_receipt_not_acked\n${PERSON_SENTENCES.delivery_receipt_not_acked}\n`,
    );
  });
});

describe("a person's mail commands", () => {
  const COMMANDS: readonly (readonly string[])[] = [
    ["send", "--to-owners", "--body", "x"],
    ["inbox"],
    ["read", "d-1"],
    ["ack", "d-1"],
  ];

  it.each(COMMANDS)("%s with --as-person and --position is a usage error, reading no token", async (...argv) => {
    const [command = "", ...rest] = argv;

    const ran = await cli([command, "--as-person", "--position", "p-1", ...rest], {
      env: { POLITBURO_TOPOLOGY: "build" },
      stdin: ADA_TOKEN,
    });

    expect([ran.exit, ran.stdout, ran.stdinRead, server.seen.length]).toEqual([EXIT.usage, "", false, 0]);
    expect(ran.stderr).toBe(
      "politburo: --position names an enrolled session's position: --as-person acts as a person, who holds none.\n",
    );
  });

  it.each(COMMANDS)("%s with --as-person and no topology is a usage error, reading no token", async (...argv) => {
    const [command = "", ...rest] = argv;

    const ran = await cli([command, "--as-person", ...rest], { stdin: ADA_TOKEN });

    expect([ran.exit, ran.stdinRead, server.seen.length]).toEqual([EXIT.usage, false, 0]);
    expect(ran.stderr).toBe("politburo: No topology: set POLITBURO_TOPOLOGY or pass --topology.\n");
  });

  it.each(COMMANDS)("%s with --as-person and no owner token is a usage error", async (...argv) => {
    const [command = "", ...rest] = argv;

    const ran = await cli([command, "--as-person", ...rest], {
      env: { POLITBURO_TOPOLOGY: "build" },
      stdinIsTerminal: true,
    });

    expect([ran.exit, server.seen.length]).toEqual([EXIT.usage, 0]);
    expect(ran.stderr).toBe(
      "politburo: No token: set POLITBURO_OWNER_TOKEN to the owner token or a person token, or give it on standard input.\n",
    );
  });

  it.each(COMMANDS)("%s with --topology but not --as-person is a usage error", async (...argv) => {
    const { enrol } = await workspace();
    const session = await enrol();
    const before = server.seen.length;

    const ran = await session.as([...argv, "--topology", "build"]);

    expect([ran.exit, server.seen.length - before]).toEqual([EXIT.usage, 0]);
    expect(ran.stderr).toBe(
      "politburo: --topology is for --as-person: a session acts in the topology it enrolled in.\n",
    );
  });

  it.each(COMMANDS)("%s with an owner token in the environment and no state says to join or enrol", async (...argv) => {
    const ran = await cli(argv, { env: ADA });

    expect([ran.exit, server.seen.length]).toEqual([EXIT.usage, 0]);
    expect(ran.stderr).toBe(
      "politburo: No session has reported in here in workspace acme: run politburo join with an invite, or politburo enrol with a code, first.\n",
    );
  });

  it.each(COMMANDS)("%s is refused as caller_unidentified for a token no one signed in", async (...argv) => {
    const [command = "", ...rest] = argv;

    const ran = await cli([command, "--as-person", ...rest], {
      env: { POLITBURO_OWNER_TOKEN: STRANGER_TOKEN, POLITBURO_TOPOLOGY: "build" },
    });

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(`politburo: refused: caller_unidentified\n${REFUSAL_SENTENCES.caller_unidentified}\n`);
  });

  it("listen with --as-person is a usage error, since a person is never notified", async () => {
    const ran = await cli(["listen", "--as-person"], { env: ADA });

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toBe(
      "politburo: listen is a session's command, since a person is never notified: list a person's mail with inbox --as-person.\n",
    );
  });
});

describe("a person's mail commands, with a closed output (#285)", () => {
  it("ends a send with the fault code, names the message sent and says not to send it again", async () => {
    const { world, worker } = await workspace();

    const ran = await asAda(["send", "--to", worker, "--body", "One."], { outputClosed: true });

    const [stored] = (await world.log()).filter((event) => event.type === "MessageStored");
    const message = stored?.stream.id ?? "";
    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: the message ${message} was sent. Do not send it again: running send again sends a second message. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    printedIds.add(message);
  });

  it("ends an inbox with the fault code, telling no cursor for notices no one saw", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    await mailForAda(session, "One.");

    const ran = await asAda(["inbox"], { outputClosed: true });

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.fault,
      "",
      "politburo: the answer could not be written to standard output (EPIPE). Run the command again to print it.\n",
    ]);
  });
});

describe("a person's refusals", () => {
  it.each(Object.entries(PERSON_SENTENCES))(
    "prints %s as its code with a person's sentence, as a refusal even for a code that stops a session",
    async (code, sentence) => {
      const answer = Object.entries(REFUSALS).find(([known]) => known === code)?.[1];
      if (answer === undefined) throw new Error(`No status for ${code}`);
      interceptions.push(() => ({
        kind: "answer",
        status: answer.status,
        body: JSON.stringify({ error: answer.stop === true ? { code, stop: true } : { code } }),
      }));

      const ran = await asAda(["ack", "d-1"]);
      const json = await asAda(["ack", "d-1", "--json"]);

      expect(sentence).toMatch(/^[A-Z][^\n]*\.$/);
      expect([ran.exit, ran.stderr]).toEqual([EXIT.refused, `politburo: refused: ${code}\n${sentence}\n`]);
      expect([json.exit, json.stderr]).toEqual([EXIT.refused, `${JSON.stringify({ error: { code } })}\n`]);
    },
  );

  it("gives a session the session's sentence for the same codes", async () => {
    const { enrol } = await workspace();
    const session = await enrol();
    interceptions.push((seen) =>
      seen.path.endsWith("/ack_receipt")
        ? { kind: "answer", status: 404, body: JSON.stringify({ error: { code: "mailbox_unknown" } }) }
        : undefined,
    );

    const ran = await session.as(["ack", "d-1"], { env: ADA });

    expect(ran.stderr).toBe(`politburo: refused: mailbox_unknown\n${REFUSAL_SENTENCES.mailbox_unknown}\n`);
    expect(REFUSAL_SENTENCES.mailbox_unknown).not.toBe(PERSON_SENTENCES.mailbox_unknown);
  });
});

// The search covers every byte every test above wrote to either stream. It
// first finds ids that are printed, so a search that finds nothing is not a
// search that could not find anything.
afterAll(() => {
  const everything = written.join("");
  expect(printedIds.size).toBeGreaterThan(3);
  for (const id of printedIds) expect(everything).toContain(id);
  expect(secrets.size).toBeGreaterThan(3);
  for (const secret of secrets) {
    expect(everything).not.toContain(secret);
    // No part of it either: every run of 16 characters of its authentication
    // code, the secret part of a code or token, all of an owner token.
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
});
