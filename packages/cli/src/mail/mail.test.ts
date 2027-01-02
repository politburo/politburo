import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  appliedTopologyAnswer,
  fetchedAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  REFUSALS,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
} from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { POSITION_KEY_MAX_LENGTH } from "../position-key/position-key.ts";
import { inCommandForm, REFUSAL_SENTENCES } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";
import { INBOX_RECEIVES_MAX } from "./inbox.ts";
import { SEND_SESSION_REQUEST_INVALID } from "./send.ts";

// `politburo send`, `inbox`, `read` and `ack` run in-process against the
// core over real HTTP on the loopback, with the fake host behind it. Each
// test applies a topology through the routes, enrols the sessions it needs
// with `politburo enrol`, each into a state folder of its own, then runs the
// commands as those sessions.

const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

// Every byte the commands wrote, across every test in this file, every secret
// they were given or kept, and ids that are printed, for the search at the end.
const written: string[] = [];
const secrets = new Set<string>();
const printedIds = new Set<string>();

let server: LoopbackServer;
let serverTime: number;
let root: string;
let interceptions: ((seen: SeenRequest, count: number) => Interception | undefined)[];

beforeEach(async () => {
  interceptions = [];
  serverTime = 10_000;
  server = await loopbackServer({
    now: () => serverTime,
    intercept: (seen, count) => interceptions.map((intercept) => intercept(seen, count)).find(Boolean),
  });
  root = mkdtempSync(join(tmpdir(), "politburo-mail-"));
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
  readonly waits: readonly number[];
  /** The command ids the command made. */
  readonly made: readonly string[];
};

type Given = {
  readonly env?: Readonly<Record<string, string>>;
  /** How the CLI was run, which the commands it names follow; plain `politburo` when absent. */
  readonly cli?: string;
  readonly stdin?: string | Uint8Array;
  readonly stdinIsTerminal?: boolean;
  /** Standard output takes nothing written with `print`, its reader gone or its disk full. */
  readonly outputClosed?: true;
};

/** Runs the CLI in-process with the state folder, arguments, environment and standard input given. */
async function cli(home: string, argv: readonly string[], given: Given = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  let stdinRead = false;
  const waits: number[] = [];
  const made: string[] = [];
  const io: Io = {
    argv,
    env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: home, ...given.env },
    stdinIsTerminal: given.stdinIsTerminal ?? false,
    stdin: () => {
      stdinRead = true;
      const input = given.stdin ?? "";
      return Promise.resolve(typeof input === "string" ? new TextEncoder().encode(input) : input);
    },
    stdout: (text) => {
      stdout += text;
      written.push(text);
    },
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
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
    cli: given.cli ?? "politburo",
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
  return { exit, stdout, stderr, stdinRead, waits, made };
}

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

/** A session enrolled by `politburo enrol` into a state folder of its own, and a way to run commands as it. */
type Session = {
  readonly position: string;
  readonly home: string;
  readonly file: string;
  readonly token: string;
  readonly as: (argv: readonly string[], given?: Given) => Promise<Ran>;
};

/** A workspace with the team applied by Ada, and a way to enrol a session for each of its positions. */
async function workspace(document = TEAM) {
  const world = server.world("acme");
  world.host.identity.signIn(ADA.person, "ada");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: nextId("apply"), topology: "build", baseVersion: 0, document },
        ADA,
      ),
    ),
  );
  const positionOf = (key: string): string => {
    const found = applied.positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    return found.id;
  };
  const enrol = async (key: string, name: string = key.replace("payments/", "")): Promise<Session> => {
    const position = positionOf(key);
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
    const state = stateIn(file);
    printedIds.add(position);
    return { position, home, file, token: state.sessionToken, as: (argv, given) => cli(home, argv, given) };
  };
  return { world, positionOf, enrol };
}

/** The state in a file, its tokens noted for the search. */
function stateIn(file: string): {
  readonly sessionToken: string;
  readonly cursor: number;
  readonly generation: number;
} {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof value !== "object" || value === null) throw new Error("State is not an object");
  if (!("sessionToken" in value) || typeof value.sessionToken !== "string") throw new Error("No session token");
  if (!("cursor" in value) || typeof value.cursor !== "number") throw new Error("No cursor");
  if (!("generation" in value) || typeof value.generation !== "number") throw new Error("No generation");
  secrets.add(value.sessionToken);
  if ("mailboxToken" in value && typeof value.mailboxToken === "object" && value.mailboxToken !== null) {
    if ("text" in value.mailboxToken && typeof value.mailboxToken.text === "string") {
      secrets.add(value.mailboxToken.text);
    }
  }
  return { sessionToken: value.sessionToken, cursor: value.cursor, generation: value.generation };
}

/** The calls to one operation the server has seen since `from`. */
function callsTo(operation: string, from = 0): readonly SeenRequest[] {
  return server.seen.slice(from).filter((seen) => seen.path === `/w/acme/v1/${operation}`);
}

function bodyOf(seen: SeenRequest | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(seen?.body ?? "null");
  if (typeof value !== "object" || value === null) throw new Error("Not an object");
  return Object.fromEntries(Object.entries(value));
}

/** Sends from `session` with `politburo send`, expecting success, and gives the message id printed. */
async function sent(session: Session, argv: readonly string[], given?: Given): Promise<string> {
  const ran = await session.as(["send", ...argv], given);
  expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  const message = ran.stdout.trimEnd();
  printedIds.add(message);
  return message;
}

/** The deliveries `session`'s inbox lists, from its saved cursor. */
async function inboxOf(session: Session, ...argv: string[]): Promise<readonly string[]> {
  const ran = await session.as(["inbox", ...argv]);
  // An empty inbox says so on standard error, and only then.
  expect([ran.exit, ran.stderr === "" || (ran.stdout === "" && ran.stderr.startsWith("politburo: no mail"))]).toEqual([
    EXIT.ok,
    true,
  ]);
  return ran.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split(" ")[0] ?? "");
}

it("uses the offline help to exchange a message over loopback (#752)", async () => {
  const { enrol } = await workspace();
  const home = join(root, "reader");
  const index = await cli(home, ["help"]);
  for (const [name, hint] of [
    ["enrol", "POLITBURO_ENROLMENT_CODE"],
    ["send", 'send --to demo/lead --kind inform --body "Ready"'],
    ["listen", "--once"],
    ["read", "read <delivery> --ack"],
    ["ack", "ack <delivery> --done"],
  ] as const) {
    expect(index.stdout).toContain(`  ${name} `);
    const page = await cli(home, ["help", name]);
    expect(page.exit).toBe(EXIT.ok);
    expect(page.stdout).toContain(hint);
  }
  const lead = await enrol("payments/lead");
  const worker = await enrol("payments/worker");
  const message = await sent(worker, ["--to", "payments/lead", "--kind", "inform", "--body", "Ready"]);
  const notice = await lead.as(["listen", "--once"]);
  expect(notice.exit).toBe(EXIT.ok);
  const [delivery, received] = notice.stdout.trim().split(" ");
  expect(received).toBe(message);
  if (!delivery) throw new Error("Missing delivery");
  printedIds.add(delivery);
  const read = await lead.as(["read", delivery, "--ack"]);
  expect(read.exit).toBe(EXIT.ok);
  expect(read.stdout).toContain("from: payments/worker");
  expect(read.stdout).toContain("Ready");
  const done = await lead.as(["ack", delivery, "--done"]);
  expect(done.exit).toBe(EXIT.ok);
  expect(done.stdout).toBe(`Acked ${delivery} as done.\n`);
});

describe("collection deadlines", () => {
  it("keeps one deadline through a lost send answer, then clears it on receipt at the boundary", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const before = server.seen.length;
    interceptions.push((_seen, count) => (count === before + 1 ? { kind: "lose" } : undefined));
    const ran = await lead.as(["send", "--to", worker.position, "--collect-within", "15m", "--body", "Once."]);
    const deadline = "1970-01-01T00:15:10.000Z";
    const [message, due] = ran.stdout.split("\n");
    expect(due).toBe(`Receipt due by ${deadline}.`);
    const calls = callsTo("send").map(bodyOf);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0]).toMatchObject({ collectWithin: 900_000 });
    const views = [["sent"], ["sent", "--message", message ?? ""]];
    for (const view of views) expect((await lead.as(view)).stdout).toContain(`receipt due by ${deadline}`);
    const positions = () =>
      cli(root, ["positions", "--as-person", "--topology", "build"], { env: { POLITBURO_OWNER_TOKEN: ADA.person } });
    expect((await positions()).stdout).toContain(`earliest receipt due by ${deadline}`);
    const inbox = await worker.as(["inbox", "--all"]);
    const delivery = inbox.stdout.split(" ")[0] ?? "";
    const guidance = `Ack receipt by ${deadline} before acting. If collection expires, do not act.`;
    expect(inbox.stdout).toContain(guidance);
    expect((await worker.as(["inbox", "--unread"])).stdout).toContain(guidance);
    expect((await worker.as(["read", delivery])).stdout).toContain(guidance);
    serverTime = 910_000;
    expect((await worker.as(["read", delivery, "--ack"])).exit).toBe(EXIT.ok);
    serverTime++;
    for (const view of views) {
      const after = await lead.as(view);
      expect(after.stdout).toContain("receipt acked");
      expect(after.stdout).not.toContain(deadline);
    }
    // The same instant is still shown as last contact because receipt came exactly then.
    const cleared = await positions();
    expect(cleared.exit).toBe(EXIT.ok);
    expect(cleared.stdout).toContain("no unread mail");
    expect(cleared.stdout).not.toContain("earliest receipt due");
    expect((await worker.as(["read", delivery])).stdout).not.toContain(deadline);
  });

  it("returns a named session's mail even if read when its receipt is late", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const limited = await lead.as([
      "send",
      "--to",
      worker.position,
      "--session",
      "1",
      "--collect-within",
      "1h30m",
      "--body",
      "Review.",
      "--json",
    ]);
    const answer = sentAnswer.parse(JSON.parse(limited.stdout));
    expect(answer.collectBy).toBe(5_410_000);
    const delivery = answer.deliveries[0] ?? "";
    const read = await worker.as(["read", delivery, "--json"]);
    expect(JSON.parse(read.stdout)).toMatchObject({ body: "Review.", collectBy: 5_410_000 });
    serverTime = 5_410_001;
    expect((await worker.as(["ack", delivery])).stderr).toContain("Do not act on this message");
    expect((await lead.as(["fetch-return", delivery])).stdout).toContain(
      "collection_expired: the deadline passed without a receipt ack. A session may have read the message",
    );
    const view = await lead.as(["sent", "--message", answer.message]);
    expect(view.stdout).toContain("before receipt was acked");
    expect(view.stdout).not.toContain("receipt due");
  });

  it("rejects unsupported recipients and durations before reading input or making a call", async () => {
    for (const options of [
      ...["14m", "30d1m", "1.5h", "1m1h", "1s", ""].map((value) => ["--to", "target", "--collect-within", value]),
      ...[
        ["--to-people"],
        ["--to-admins"],
        ["--to-owners"],
        ["--to-team", "team"],
        ["--to-group", "team/pool"],
        ["--to-session", "a@1"],
      ].map((address) => [...address, "--collect-within", "1d"]),
    ]) {
      const result = await cli(root, ["send", ...options, "--kind", "inform"]);
      expect(result).toMatchObject({ exit: EXIT.usage, stdinRead: false, stdout: "" });
      expect(result.stderr).toContain("--collect-within");
    }
    expect(server.seen).toHaveLength(0);
  });

  it("never retries without a limit when an older server refuses it", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push(() => ({
      kind: "answer",
      status: 400,
      body: JSON.stringify({ error: { code: "request_invalid", path: [] } }),
    }));
    const refused = await lead.as([
      "send",
      "--to",
      "target",
      "--session",
      "1",
      "--collect-within",
      "30d",
      "--body",
      "Ship.",
    ]);
    expect(refused.stderr).toContain("An older server may refuse --collect-within. Check sent before trying again.");
    expect(refused.stdout).toBe("");
    const person = await cli(
      root,
      ["send", "--as-person", "--topology", "build", "--to", "target", "--collect-within", "15m", "--body", "Ship."],
      { env: { POLITBURO_OWNER_TOKEN: ADA.person } },
    );
    expect(person.stderr).toContain("Check with the recipient before trying again.");
    expect(callsTo("send").map(bodyOf)).toMatchObject([{ collectWithin: 2_592_000_000 }, { collectWithin: 900_000 }]);
  });
});

describe("send", () => {
  it("sends a direct to a position, the body from --body, and prints the message id", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const ran = await lead.as(["send", "--to", worker.position, "--body", "Ship the release notes."]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*\n$/);
    const [call] = callsTo("send");
    expect(call?.headers.authorization).toBe(`Bearer ${lead.token}`);
    expect(bodyOf(call)).toEqual({
      commandId: ran.made[0],
      topology: "build",
      to: { kind: "position", position: worker.position },
      kind: "direct",
      body: "Ship the release notes.",
    });
    expect(ran.made).toHaveLength(1);
    const [delivery] = await inboxOf(worker);
    const read = await worker.as(["read", delivery ?? "", "--json"]);
    expect(fetchedAnswer.parse(JSON.parse(read.stdout))).toMatchObject({
      kind: "direct",
      sender: { kind: "position", position: lead.position, generation: 1 },
      body: "Ship the release notes.",
    });
    printedIds.add(ran.stdout.trimEnd());
  });

  it("sends an inform to the topology's owners, the body from standard input", async () => {
    const { world, enrol } = await workspace();
    const worker = await enrol("payments/worker");

    const message = await sent(worker, ["--to-owners", "--kind", "inform"], { stdin: "Blocked: needs a person.\n" });

    expect(bodyOf(callsTo("send")[0])).toMatchObject({
      to: { kind: "person_role", role: "owner" },
      kind: "inform",
      body: "Blocked: needs a person.\n",
    });
    const received = receivedAnswer.parse(resultOf(await world.post("receive", { topology: "build", after: 0 }, ADA)));
    expect(received.notices.map((notice) => notice.message)).toEqual([message]);
  });

  it("sends a body from a file exactly as its bytes are, and a reference", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const body = "\uFEFFLine one\r\n\ttabbed\u0000nul \u{1F680}\n\n  trailing  ";
    const file = join(root, "body.txt");
    writeFileSync(file, body, "utf8");

    await sent(lead, ["--to", worker.position, "--body-file", file, "--reference", "https://example.org/pulls/7"]);

    const [delivery] = await inboxOf(worker);
    const read = await worker.as(["read", delivery ?? "", "--json"]);
    expect(fetchedAnswer.parse(JSON.parse(read.stdout))).toMatchObject({
      body,
      reference: "https://example.org/pulls/7",
    });
  });

  it("prints the message and its deliveries as JSON with --json", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const ran = await lead.as(["send", "--to", worker.position, "--body", "One.", "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    const answer = sentAnswer.parse(JSON.parse(ran.stdout));
    expect(answer.deliveries).toHaveLength(1);
    expect(await inboxOf(worker)).toEqual(answer.deliveries);
  });

  it("retries a send whose answer was lost under the same command id, and stores one message", async () => {
    const { world, enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const before = server.seen.length;
    interceptions.push((_seen, count) => (count === before + 1 ? { kind: "lose" } : undefined));

    const ran = await lead.as(["send", "--to", worker.position, "--body", "Once."]);

    expect([ran.exit, ran.waits, ran.made.length]).toEqual([EXIT.ok, [1_000], 1]);
    const calls = callsTo("send", before).map(bodyOf);
    expect(calls).toEqual([calls[0], calls[0]]);
    const stored = (await world.log()).filter((event) => event.type === "MessageStored");
    expect(stored.map((event) => event.stream.id)).toEqual([ran.stdout.trimEnd()]);
    expect(await inboxOf(worker)).toHaveLength(1);
  });

  it("gives two separate sends two command ids, and stores two messages", async () => {
    const { world, enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const first = await sent(lead, ["--to", worker.position, "--body", "Same."]);
    const second = await sent(lead, ["--to", worker.position, "--body", "Same."]);

    const ids = callsTo("send").map((call) => bodyOf(call).commandId);
    expect(new Set(ids).size).toBe(2);
    expect(first).not.toBe(second);
    expect((await world.log()).filter((event) => event.type === "MessageStored")).toHaveLength(2);
  });

  it("addresses people and admins separately and defaults both to inform", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    expect((await worker.as(["send", "--to-people", "--body", "Help"])).exit).toBe(EXIT.ok);
    expect((await worker.as(["send", "--to-admins", "--body", "Help"])).stderr).toContain("message_recipient_unknown");
    expect(callsTo("send").map(bodyOf)).toMatchObject([
      { to: { kind: "people" }, kind: "inform" },
      { to: { kind: "person_role", role: "admin" }, kind: "inform" },
    ]);
    for (const options of [
      ["--to-people", "--to-owners"],
      ["--to-admins", "--to-people"],
      ["--to-admins", "--session", "1"],
    ]) {
      expect((await worker.as(["send", ...options, "--body", "Help"])).exit).toBe(EXIT.usage);
    }
    expect(callsTo("send")).toHaveLength(2);
  });

  it("sends one message to a team or selection and shows only the count of other recipients", async () => {
    const payments = { ...TEAM.teams.payments, another: { role: "worker" } };
    const { enrol } = await workspace({ ...TEAM, teams: { payments } });
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const another = await enrol("payments/another");
    const team = await lead.as(["send", "--to-team", "payments", "--kind", "direct", "--body", "Claim first"]);
    expect([team.exit, team.stderr]).toEqual([EXIT.ok, ""]);
    expect(team.stdout.trim().split("\n")).toHaveLength(3);
    const selection = await lead.as([
      "send",
      "--to-session",
      `${worker.position}@1`,
      "--to-session",
      `${another.position}@1`,
      "--kind",
      "inform",
      "--body",
      "Update",
      "--json",
    ]);
    expect([selection.exit, selection.stderr]).toEqual([EXIT.ok, ""]);
    const sent = sentAnswer.parse(JSON.parse(selection.stdout));
    printedIds.add(sent.message);
    expect(sent.deliveries).toHaveLength(2);
    expect(callsTo("send").map(bodyOf)).toMatchObject([
      { to: { kind: "team", team: "payments" } },
      {
        to: {
          kind: "selection",
          sessions: [
            { position: worker.position, generation: 1 },
            { position: another.position, generation: 1 },
          ],
        },
      },
    ]);
    const inbox = await worker.as(["inbox"]);
    expect(inbox.stdout.match(/also sent to 1 other\b/g)).toHaveLength(2);
    expect(inbox.stdout.split(/\s+/)).not.toContain(another.position);
    const delivery = inbox.stdout.split(" ")[0] ?? "";
    expect(team.stdout.split("\n")).toContain(delivery);
    expect((await worker.as(["inbox", "--unread"])).stdout).toContain("also sent to 1 other");
    await enrol("payments/another", "replacement");
    const read = await worker.as(["read", delivery]);
    expect(read.stdout).toContain("also sent to 1 other");
    expect(read.stdout.split(/[^\w-]+/)).not.toContain(another.position);
    expect((await worker.as(["inbox", "--all"])).stdout).toContain("also sent to 1 other");
  });

  it("sends to one group with the same output as a team", async () => {
    const payments = { ...TEAM.teams.payments, pool: { role: "worker", up_to: 2 } };
    const { world, enrol } = await workspace({ ...TEAM, teams: { payments } });
    const lead = await enrol("payments/lead");
    const group = "payments/pool";
    for (const id of ["first", "second"]) {
      const { code } = issuedRoleInviteAnswer.parse(
        resultOf(await world.post("issue_role_invite", { commandId: nextId("issue"), topology: "build", group }, ADA)),
      );
      secrets.add(code);
      const joined = reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: id, code })));
      secrets.add(joined.token);
    }
    const result = await lead.as(["send", "--to-group", group, "--kind", "inform", "--body", "Update"]);
    expect([result.exit, result.stderr]).toEqual([EXIT.ok, ""]);
    expect(result.stdout.trim().split("\n")).toHaveLength(3);
    expect(callsTo("send").map(bodyOf)).toMatchObject([{ to: { kind: "group", group }, kind: "inform" }]);
  });

  it("requires one multicast address and explicit kind before reading stdin", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const team = ["--to-team", "payments"];
    const selection = ["--to-session", "id@1"];
    const group = ["--to-group", "payments/pool"];
    for (const options of [
      team,
      selection,
      group,
      ...[
        [...team, ...selection],
        [...group, ...team],
        [...group, ...selection],
        [...group, ...group],
        [...group, "--session", "1"],
        [...group, "--to", "id"],
        [...group, "--to-people"],
        ["--to-group", "pool"],
        ["--to-group", "payments/pool.member"],
        [...team, ...team],
        [...team, "--to", "id"],
        [...selection, "--to-owners"],
        [...selection, "--session", "1"],
        [...selection, ...selection],
        ["--to-team", "/"],
        ...["a/b@1", "id", "id@0", "id@1@2", "id@9007199254740992"].map((value) => ["--to-session", value]),
        Array.from({ length: 31 }, (_, i) => ["--to-session", `id${i}@1`]).flat(),
      ].map((args) => [...args, "--kind", "inform"]),
    ]) {
      expect(await lead.as(["send", ...options])).toMatchObject({ exit: EXIT.usage, stdinRead: false });
    }
    expect(callsTo("send")).toHaveLength(0);
  });

  it("sends all 30 selected sessions once with their supplied generations", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const sessions = Array.from({ length: 30 }, (_, i) => ({ position: `selected-${i}`, generation: i + 2 }));
    const options = sessions.flatMap(({ position, generation }) => ["--to-session", `${position}@${generation}`]);
    // The positions need not exist to inspect the one request that reached the server.
    await lead.as(["send", ...options, "--kind", "inform", "--body", "Update"]);
    expect(
      callsTo("send")
        .map(bodyOf)
        .map((request) => request.to),
    ).toEqual([{ kind: "selection", sessions }]);
  });

  it("never splits a refused multicast into single sends", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push(() => ({
      kind: "answer",
      status: 400,
      body: JSON.stringify({ error: { code: "request_invalid", path: ["to", "kind"] } }),
    }));
    for (const options of [
      ["--to-team", "payments"],
      ["--to-group", "payments/pool"],
      ["--to-session", "a@1", "--to-session", "b@2"],
    ]) {
      const ran = await lead.as(["send", ...options, "--kind", "inform", "--body", "Update"]);
      expect(ran.stderr).toContain("request_invalid");
    }
    expect(callsTo("send")).toHaveLength(3);
  });

  it("explains the older server's refusal without retrying to a different audience", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    interceptions.push(() => ({
      kind: "answer",
      status: 400,
      body: JSON.stringify({ error: { code: "request_invalid", path: ["to", "kind"] } }),
    }));
    for (const option of ["--to-people", "--to-admins"]) {
      const ran = await worker.as(["send", option, "--body", "Help"]);
      expect(ran.stderr).toContain(
        "no such addressee. This attempt stored nothing. An earlier attempt may have succeeded. Check sent",
      );
    }
    expect(callsTo("send")).toHaveLength(2);
  });

  it("sends an inform to the owners when no kind is given, since no grant lets a session direct a person", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");

    const ran = await worker.as(["send", "--to-owners", "--body", "Blocked."]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(bodyOf(callsTo("send")[0])).toMatchObject({ to: { kind: "person_role", role: "owner" }, kind: "inform" });
  });

  it("still sends a directive to a position when no kind is given", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const ran = await lead.as(["send", "--to", worker.position, "--body", "Do this."]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(bodyOf(callsTo("send")[0]).kind).toBe("direct");
  });

  it("is refused for a directive to the owners, and says to send it as an inform", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");

    const ran = await worker.as(["send", "--to-owners", "--kind", "direct", "--body", "Do this."]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(
      'politburo: refused: send_not_authorised {"grantKind":"direct"}\n' +
        "The topology does not let this position send that kind of message to that recipient: check its charter, which enrol or join printed and `politburo charter` prints again. " +
        "A message to owners or admins is always an inform. To another position, a directive needs a `may direct` mark in what `politburo positions` prints, and an inform needs that position's role and team in the charter's \"Whom you may message\" line; nothing goes to a position `politburo positions` does not list.\n",
    );
  });

  it("gives a refusal's nextAt as a time and how long from now, and no such line for a limit no time frees (#381, step 4)", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const refusals = [
      { code: "send_limit_reached", limit: "pair_per_hour", bound: 120, nextAt: 10_000 + 750_000 },
      { code: "send_limit_reached", limit: "mail_not_taken", bound: 50 },
    ];
    interceptions.push((seen) =>
      seen.path.endsWith("/send")
        ? { kind: "answer", status: 429, body: JSON.stringify({ error: refusals.shift() }) }
        : undefined,
    );

    const rate = await lead.as(["send", "--to", worker.position, "--body", "Do this."]);
    const taken = await lead.as(["send", "--to", worker.position, "--body", "Do this."]);

    expect([rate.exit, taken.exit]).toEqual([EXIT.refused, EXIT.refused]);
    expect(rate.stderr).toBe(
      'politburo: refused: send_limit_reached {"limit":"pair_per_hour","bound":120,"nextAt":760000}\n' +
        "The earliest it might pass: 1970-01-01T00:12:40.000Z, in 12m, which is no promise.\n" +
        `${REFUSAL_SENTENCES.send_limit_reached}\n`,
    );
    expect(taken.stderr).toBe(
      `politburo: refused: send_limit_reached {"limit":"mail_not_taken","bound":50}\n${REFUSAL_SENTENCES.send_limit_reached}\n`,
    );
  });

  it("is refused, with the code and a sentence, when the topology does not let the session send it", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const ran = await worker.as(["send", "--to", lead.position, "--body", "Do this."]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(
      `politburo: refused: send_not_authorised {"grantKind":"direct"}\n${REFUSAL_SENTENCES.send_not_authorised}\n`,
    );
  });

  it("is a usage error, calling nothing and reading no standard input, for a recipient or kind given wrongly", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const before = server.seen.length;
    const cases: readonly (readonly [readonly string[], string])[] = [
      [["--body", "x"], "Name the recipient once"],
      [["--to", lead.position, "--to-owners", "--body", "x"], "Name the recipient once"],
      [["--to", "pasted.secret", "--body", "x"], "--to takes a position key, such as app/workers-1, or its id"],
      [["--to-owners", "--kind", "order", "--body", "x"], "--kind is direct or inform."],
      [["--to-owners", "--body", "x", "--body-file", "y"], "Give the body once"],
    ];
    for (const [argv, message] of cases) {
      const ran = await lead.as(["send", ...argv]);
      expect([ran.exit, ran.stdout, ran.stdinRead]).toEqual([EXIT.usage, "", false]);
      expect(ran.stderr).toContain(message);
      expect(ran.stderr).not.toContain("pasted");
    }
    expect(server.seen.length).toBe(before);
  });

  it("takes the last of a repeated --body, as Node's parser does", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");

    await sent(worker, ["--to-owners", "--kind", "inform", "--body", "x", "--body", "y"]);

    expect(bodyOf(callsTo("send")[0]).body).toBe("y");
  });

  it("is a usage error, rather than a silent wait, with no body and a terminal for standard input", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const before = server.seen.length;

    const ran = await lead.as(["send", "--to-owners"], { stdinIsTerminal: true });

    expect([ran.exit, ran.stdinRead, server.seen.length]).toEqual([EXIT.usage, false, before]);
    expect(ran.stderr).toContain("No body");
  });

  it("is a usage error, calling nothing, for an empty body from any source", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const before = server.seen.length;
    const file = join(root, "empty.txt");
    writeFileSync(file, "");

    for (const [argv, given] of [
      [["--body", ""], {}],
      [["--body-file", file], {}],
      [[], { stdin: "" }],
    ] as const) {
      const ran = await worker.as(["send", "--to-owners", "--kind", "inform", ...argv], given);
      expect([ran.exit, ran.stderr]).toEqual([EXIT.usage, "politburo: The body is empty: give the message's text.\n"]);
    }
    expect(server.seen.length).toBe(before);
  });

  it("sends a body of one space, which is text", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");

    await sent(worker, ["--to-owners", "--kind", "inform"], { stdin: " " });

    expect(bodyOf(callsTo("send")[0]).body).toBe(" ");
  });

  it("is a usage error for a body that is not UTF-8, or a body file that cannot be read, naming no path", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const before = server.seen.length;
    const file = join(root, "not-utf8.bin");
    writeFileSync(file, Uint8Array.of(0x48, 0xff, 0x49));

    const fromStdin = await lead.as(["send", "--to-owners"], { stdin: Uint8Array.of(0xc3, 0x28) });
    const fromFile = await lead.as(["send", "--to-owners", "--body-file", file]);
    const missing = await lead.as(["send", "--to-owners", "--body-file", join(root, "secret-name")]);

    expect([fromStdin.exit, fromFile.exit, missing.exit]).toEqual([EXIT.usage, EXIT.usage, EXIT.usage]);
    expect(fromStdin.stderr).toBe("politburo: The body on standard input is not UTF-8 text.\n");
    expect(fromFile.stderr).toBe("politburo: The body file is not UTF-8 text.\n");
    expect(missing.stderr).toBe("politburo: The body file cannot be read (ENOENT).\n");
    expect(server.seen.length).toBe(before);
  });

  it("prints message_sender_earlier_session as a refusal, not a stop", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push((seen) =>
      seen.path.endsWith("/send")
        ? { kind: "answer", status: 409, body: JSON.stringify({ error: { code: "message_sender_earlier_session" } }) }
        : undefined,
    );

    const ran = await lead.as(["send", "--to-owners", "--kind", "inform", "--body", "x"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(
      `politburo: refused: message_sender_earlier_session\n${REFUSAL_SENTENCES.message_sender_earlier_session}\n`,
    );
  });
});

describe("send --session (#360)", () => {
  it("sends to one session of a position by its id, and the recipient's read names it with a to: line", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const first = await sent(lead, ["--to", worker.position, "--session", "1", "--body", "For you alone."]);
    const second = await sent(lead, ["--to", worker.position, "--session", "1", "--body", "And this."]);

    expect(callsTo("send").map((call) => bodyOf(call).to)).toEqual([
      { kind: "session", position: worker.position, generation: 1 },
      { kind: "session", position: worker.position, generation: 1 },
    ]);
    const deliveries = await inboxOf(worker);
    expect(deliveries).toHaveLength(2);
    const read = await worker.as(["read", deliveries[0] ?? ""]);
    expect([read.exit, read.stderr]).toEqual([EXIT.ok, ""]);
    expect(read.stdout).toBe(
      `kind: direct\nfrom: payments/lead (position ${lead.position}, generation 1)\n` +
        "to: the session of generation 1 alone; it goes back to its sender if that session ends before it is acked as done\n" +
        "\nFor you alone.",
    );
    const json = await worker.as(["read", deliveries[1] ?? "", "--json"]);
    expect(fetchedAnswer.parse(JSON.parse(json.stdout))).toMatchObject({
      to: { kind: "session", generation: 1 },
      body: "And this.",
    });
    expect([first, second].every((message) => message !== "")).toBe(true);
  });

  it("prints no to: line for mail sent to the position", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "For whoever holds it."]);

    const [delivery] = await inboxOf(worker);
    const read = await worker.as(["read", delivery ?? ""]);

    expect(read.stdout).not.toContain("\nto: ");
  });

  it("is refused, with its sentence, for a session that no longer holds the position, and sends nothing", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    await enrol("payments/worker");
    const later = await enrol("payments/worker", "worker-again");

    const ran = await lead.as(["send", "--to", later.position, "--session", "1", "--body", "Too late."]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(
      `politburo: refused: message_recipient_session_not_current\n${REFUSAL_SENTENCES.message_recipient_session_not_current}\n`,
    );
    expect(await inboxOf(later)).toEqual([]);
  });

  it("says a server that did not take the call may be from before sends to one session, and says so only with --session", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    // A server from before part 5 refuses the session member as its strict schema refuses any key it does not know.
    interceptions.push((seen) =>
      seen.path === "/w/acme/v1/send"
        ? {
            kind: "answer",
            status: 400,
            body: JSON.stringify({ error: { code: "request_invalid", path: ["to", "kind"] } }),
          }
        : undefined,
    );

    const toSession = await lead.as(["send", "--to", worker.position, "--session", "1", "--body", "x"]);
    const toPosition = await lead.as(["send", "--to", worker.position, "--body", "x"]);

    expect([toSession.exit, toSession.stderr]).toEqual([
      EXIT.refused,
      `politburo: refused: request_invalid {"path":["to","kind"]}\n${SEND_SESSION_REQUEST_INVALID}\n`,
    ]);
    expect([toPosition.exit, toPosition.stderr]).toEqual([
      EXIT.refused,
      `politburo: refused: request_invalid {"path":["to","kind"]}\n${REFUSAL_SENTENCES.request_invalid}\n`,
    ]);
  });

  it("is a usage error, calling nothing, for a generation given wrongly, with a key or with --to-owners", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const before = server.seen.length;
    const cases: readonly (readonly [readonly string[], string])[] = [
      [["--to-owners", "--session", "1"], "--session names a session of the position --to names"],
      [["--to", worker.position, "--session", "0"], "--session takes a session's generation"],
      [["--to", worker.position, "--session", "01"], "--session takes a session's generation"],
      [["--to", worker.position, "--session", "+1"], "--session takes a session's generation"],
      [["--to", worker.position, "--session", "1.5"], "--session takes a session's generation"],
      [["--to", worker.position, "--session", "9007199254740992"], "--session takes a session's generation"],
      [["--to", "payments/worker", "--session", "1"], "--session goes with the position's id in --to, not its key"],
      // A key is told of first, since no generation goes with one, whatever it is.
      [["--to", "payments/worker", "--session", "0"], "--session goes with the position's id in --to, not its key"],
      [["--to", "payments/worker", "--session", "two"], "--session goes with the position's id in --to, not its key"],
    ];

    for (const [argv, message] of cases) {
      const ran = await lead.as(["send", ...argv, "--body", "x"]);
      expect([ran.exit, ran.stdout, ran.stdinRead]).toEqual([EXIT.usage, "", false]);
      expect(ran.stderr).toContain(message);
    }
    expect(server.seen.length).toBe(before);
  });

  it("takes no key, since a key removed and added back names a new position whose first session is generation 1 again", async () => {
    const { world, enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const old = await enrol("payments/worker");
    const without = { ...TEAM, teams: { payments: { lead: { role: "lead" } } } };
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: nextId("apply"), topology: "build", baseVersion: 1, document: without },
        ADA,
      ),
    );
    expect((await old.as(["hand-over"])).exit).toBe(EXIT.ok);
    const again = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: nextId("apply"), topology: "build", baseVersion: 2, document: TEAM },
          ADA,
        ),
      ),
    );
    const added = again.positions.find((position) => position.key === "payments/worker")?.id ?? "";
    expect(added).not.toBe(old.position);
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: nextId("issue"), topology: "build", position: added },
          ADA,
        ),
      ),
    );
    secrets.add(issued.code);
    printedIds.add(added);
    const home = join(root, "worker-added");
    const enrolled = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: issued.code } });
    expect(enrolled.exit).toBe(EXIT.ok);
    expect(stateIn(join(home, "sessions", "acme", `${added}.json`)).generation).toBe(1);
    const before = callsTo("send").length;

    const byOldId = await lead.as(["send", "--to", old.position, "--session", "1", "--body", "To the one who asked."]);
    const byKey = await lead.as([
      "send",
      "--to",
      "payments/worker",
      "--session",
      "1",
      "--body",
      "To the one who asked.",
    ]);

    expect([byOldId.exit, byOldId.stdout]).toEqual([EXIT.refused, ""]);
    expect(byOldId.stderr).toContain("message_recipient_retired");
    expect([byKey.exit, byKey.stdout, byKey.stderr]).toEqual([
      EXIT.usage,
      "",
      "politburo: --session goes with the position's id in --to, not its key: a key removed and added back names a new position, whose first session is generation 1 again. Give the id and the generation from the same line: read's from: line for a reply, or a line of positions.\n",
    ]);
    expect(callsTo("send").length).toBe(before + 1);
    const inbox = await cli(home, ["inbox"]);
    expect(inbox.stdout).toBe("");
  });

  it("takes the largest safe generation, which the server then refuses as no current session", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const ran = await lead.as(["send", "--to", worker.position, "--session", "9007199254740991", "--body", "x"]);

    expect(ran.stderr).toContain("message_recipient_session_not_current");
    expect(bodyOf(callsTo("send")[0]).to).toEqual({
      kind: "session",
      position: worker.position,
      generation: 9007199254740991,
    });
  });
});

describe("send --to a key (#374)", () => {
  it("looks the key up in one list call, sends to its id, and says nothing of the lookup", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const ran = await lead.as(["send", "--to", "payments/worker", "--body", "By key."]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(callsTo("list_positions")).toHaveLength(1);
    expect(bodyOf(callsTo("send")[0])).toMatchObject({ to: { kind: "position", position: worker.position } });
    expect(await inboxOf(worker)).toHaveLength(1);
    printedIds.add(ran.stdout.trimEnd());
  });

  it("gives one sentence for a key no position has and one the sender may not address, and sends nothing", async () => {
    const { world, enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const widened = { ...TEAM, teams: { ...TEAM.teams, audit: { clerk: { role: "worker" } } } };
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: nextId("apply"), topology: "build", baseVersion: 1, document: widened },
        ADA,
      ),
    );
    const listed = await worker.as(["positions"]);
    expect(listed.stdout).not.toContain("audit/clerk");

    const unknown = await worker.as(["send", "--to", "payments/nobody", "--body", "Hello."]);
    const unaddressable = await worker.as(["send", "--to", "audit/clerk", "--body", "Hello."]);

    expect([unknown.exit, unknown.stdout]).toEqual([EXIT.refused, ""]);
    expect([unaddressable.exit, unaddressable.stdout]).toEqual([EXIT.refused, ""]);
    expect(unknown.stderr).toBe(
      `politburo: No position you may address has that key: politburo positions --position ${worker.position} lists those you may.\n`,
    );
    expect(unaddressable.stderr).toBe(unknown.stderr);
    expect(callsTo("send")).toEqual([]);
    expect(unaddressable.made).toEqual([]);
  });

  it("names the listing a key's refusal gives in the form the CLI was run, with the session's own position however it was chosen (#374)", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const npx = "npx -y @politburo/cli@1.2.3";

    const named = await worker.as(
      ["send", "--to", "payments/nobody", "--body", "Hello.", "--position", worker.position],
      { cli: npx },
    );
    const unnamed = await worker.as(["send", "--to", "payments/nobody", "--body", "Hello."], { cli: npx });

    expect([named.exit, named.stderr]).toEqual([
      EXIT.refused,
      `politburo: No position you may address has that key: ${npx} positions --position ${worker.position} lists those you may.\n`,
    ]);
    // Chosen without --position, the session is still named, so the command runs where its environment does not choose it.
    expect(unnamed.stderr).toBe(named.stderr);
    expect(callsTo("send")).toEqual([]);
  });

  it("acts as the session kept under the key --position names, and refuses a key no session here staffs", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");

    const found = await worker.as(["inbox", "--position", "payments/worker"]);
    const other = await worker.as(["inbox", "--position", "payments/lead"]);

    expect(found.exit).toBe(EXIT.ok);
    expect([other.exit, other.stdout, other.stderr]).toEqual([
      EXIT.usage,
      "",
      "politburo: No session kept here in workspace acme staffs a position with that key: name the position by its id, or report in as it first.\n",
    ]);
    expect(callsTo("receive")).toHaveLength(1);
  });

  it("refuses a key in POLITBURO_POSITION before any call, which takes an id alone, and takes the id there (the owners' ruling on #374)", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const before = server.seen.length;

    const byKey = await worker.as(["inbox"], { env: { POLITBURO_POSITION: "payments/worker" } });
    const afterKey = server.seen.length;
    const flagOverKey = await worker.as(["inbox", "--position", "payments/worker"], {
      env: { POLITBURO_POSITION: "payments/worker" },
    });
    const byId = await worker.as(["inbox"], { env: { POLITBURO_POSITION: worker.position } });

    expect([byKey.exit, byKey.stdout, byKey.stderr]).toEqual([
      EXIT.usage,
      "",
      "politburo: POLITBURO_POSITION takes a position's id alone, not its key: set it to the id, or name the key with --position.\n",
    ]);
    expect(afterKey).toBe(before);
    expect(flagOverKey.exit).toBe(EXIT.ok);
    expect(byId.exit).toBe(EXIT.ok);
  });

  it("prints no part of a value given for --to that no position has, which may be a secret pasted in the wrong place", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    // Shaped as a base64 token: it holds a slash, so it reads as a key and is looked up.
    const secret = "q8Xv2LmZ0pR7tNcW/fY3hJ9kD1sB6uE4aG5iO0yTzQw=";

    const text = await lead.as(["send", "--to", secret, "--body", "Hello."]);
    const json = await lead.as(["send", "--to", secret, "--body", "Hello.", "--json"]);

    expect([text.exit, json.exit]).toEqual([EXIT.refused, EXIT.refused]);
    expect(callsTo("list_positions")).toHaveLength(2);
    for (const ran of [text, json]) {
      for (let at = 0; at + 16 <= secret.length; at += 1) {
        expect(ran.stdout + ran.stderr).not.toContain(secret.slice(at, at + 16));
      }
    }
  });

  it("names this session's own by its id when two states kept here have the key --position names", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const kept = JSON.parse(readFileSync(worker.file, "utf8"));
    const twin = join(dirname(worker.file), "worker-twin.json");
    writeFileSync(twin, JSON.stringify({ ...kept, position: "worker-twin" }), { mode: 0o600 });

    const ran = await worker.as(["inbox", "--position", "payments/worker"]);

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.usage,
      "",
      `politburo: Several sessions kept here in workspace acme have the key payments/worker (${[worker.position, "worker-twin"].sort().join(", ")}), as a retired position's state kept beside its successor's may: name this session's own by its id with --position.\n`,
    ]);
  });

  it("refuses with a code of its own in JSON", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");

    const ran = await lead.as(["send", "--to", "payments/nobody", "--body", "Hello.", "--json"]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(JSON.parse(ran.stderr)).toMatchObject({ error: { code: "position_key_unknown" } });
  });

  it("refuses a key past its bound before any call, and still reads one at the bound", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const atBound = `payments/${"w".repeat(POSITION_KEY_MAX_LENGTH - "payments/".length)}`;

    const past = await lead.as(["send", "--to", `${atBound}x`, "--body", "Hello."]);
    const at = await lead.as(["send", "--to", atBound, "--body", "Hello."]);

    expect([past.exit, past.stderr]).toEqual([
      EXIT.usage,
      `politburo: --to takes a position key of at most ${POSITION_KEY_MAX_LENGTH} characters.\n`,
    ]);
    expect(at.exit).toBe(EXIT.refused);
    expect(at.stderr).toContain("No position you may address has that key");
    expect(callsTo("list_positions")).toHaveLength(1);
  });

  it("asks for the id where the server has no list of positions", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 404,
            body: JSON.stringify({ error: { code: "route_unknown", message: "No such route." } }),
          }
        : undefined,
    );

    const ran = await lead.as(["send", "--to", "payments/worker", "--body", "Hello."]);

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.refused,
      "politburo: This server cannot list positions, so a key cannot be looked up on it: give the position's id instead, or check the workspace's name, that something is applied there and that you hold a role there, since a server answers so for a workspace it does not show you, and that POLITBURO_URL is the server's base URL, without /w/<workspace>, since a URL that names no Politburo server is answered the same way.\n",
    ]);
    expect(callsTo("send")).toEqual([]);
  });

  it("sends to the id the list gave, so a key removed and added back after the list is refused, not sent on", async () => {
    const { world, enrol, positionOf } = await workspace();
    const lead = await enrol("payments/lead");
    const before = await lead.as(["positions", "--json"]);
    // Never staffed, so an apply that removes it retires it at once.
    const retired = positionOf("payments/worker");
    const without = { ...TEAM, teams: { payments: { lead: { role: "lead" } } } };
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: nextId("apply"), topology: "build", baseVersion: 1, document: without },
        ADA,
      ),
    );
    const again = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: nextId("apply"), topology: "build", baseVersion: 2, document: TEAM },
          ADA,
        ),
      ),
    );
    const added = again.positions.find((position) => position.key === "payments/worker")?.id;
    expect(added).not.toBe(retired);
    // The list as it was read before the change, as a send whose lookup ran first would have read it.
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: JSON.parse(before.stdout) }) }
        : undefined,
    );

    const ran = await lead.as(["send", "--to", "payments/worker", "--body", "To the old one."]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(bodyOf(callsTo("send")[0])).toMatchObject({ to: { kind: "position", position: retired } });
  });
});

describe("inbox", () => {
  it("lists one line per notice after the saved cursor, and keeps the cursor where it was", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const first = await sent(lead, ["--to", worker.position, "--body", "One."]);
    const second = await sent(lead, ["--to", worker.position, "--body", "Two."]);
    const cursor = stateIn(worker.file).cursor;

    const ran = await worker.as(["inbox"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const lines = ran.stdout
      .trimEnd()
      .split("\n")
      .map((line) => line.split(" "));
    expect(lines.map((line) => line[1])).toEqual([first, second]);
    for (const line of lines) {
      expect(line).toHaveLength(3);
      expect(Number(line[2])).toBeGreaterThan(cursor);
      printedIds.add(line[0] ?? "");
    }
    expect(bodyOf(callsTo("receive")[0])).toEqual({ topology: "build", after: cursor });
    expect(callsTo("receive")[0]?.headers.authorization).toBe(`Bearer ${worker.token}`);
    expect(stateIn(worker.file).cursor).toBe(cursor);
    expect((await worker.as(["inbox"])).stdout).toBe(ran.stdout);
  });

  it("lists nothing when no mail waits, and says so in one line on standard error, naming --all", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const empty = await worker.as(["inbox"]);
    const emptyJson = await worker.as(["inbox", "--json"]);
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    await worker.as(["inbox", "--advance"]);
    const cursor = stateIn(worker.file).cursor;
    const after = await worker.as(["inbox"]);

    expect([empty.exit, empty.stdout, empty.stderr]).toEqual([
      EXIT.ok,
      "",
      "politburo: no mail after cursor 0. inbox --all lists every delivery from the start, those already acked too.\n",
    ]);
    expect([emptyJson.exit, emptyJson.stdout, emptyJson.stderr]).toEqual([
      EXIT.ok,
      `${JSON.stringify({ notices: [], returns: [], next: 0, more: false })}\n`,
      "",
    ]);
    expect(cursor).toBeGreaterThan(0);
    expect([after.exit, after.stdout, after.stderr]).toEqual([
      EXIT.ok,
      "",
      `politburo: no mail after cursor ${cursor}. inbox --all lists every delivery from the start, those already acked too.\n`,
    ]);
  });

  it("says a mailbox has had no delivery when --all lists nothing, and says nothing when it lists mail", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const none = await worker.as(["inbox", "--all"]);
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const some = await worker.as(["inbox", "--all"]);

    expect([none.exit, none.stdout, none.stderr]).toEqual([
      EXIT.ok,
      "",
      "politburo: no mail: this mailbox has had no delivery.\n",
    ]);
    expect([some.exit, some.stdout.split("\n").length, some.stderr]).toEqual([EXIT.ok, 2, ""]);
  });

  it("keeps the cursor after what it listed with --advance, so the next lists only newer mail", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [old] = await inboxOf(worker);

    const advanced = await worker.as(["inbox", "--advance"]);
    const newer = await sent(lead, ["--to", worker.position, "--body", "Two."]);
    const after = await worker.as(["inbox"]);

    expect(advanced.exit).toBe(EXIT.ok);
    expect(advanced.stdout.split(" ")[0]).toBe(old);
    expect(stateIn(worker.file).cursor).toBe(Number(advanced.stdout.trimEnd().split(" ")[2]));
    expect(after.stdout.trimEnd().split(" ")[1]).toBe(newer);
  });

  it("reads from the start with --all, whatever the saved cursor", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    await worker.as(["inbox", "--advance"]);
    expect(await inboxOf(worker)).toEqual([]);
    const cursor = stateIn(worker.file).cursor;
    const before = server.seen.length;

    const all = await inboxOf(worker, "--all");

    expect(all).toHaveLength(1);
    expect(bodyOf(callsTo("receive", before)[0]).after).toBe(0);
    expect(stateIn(worker.file).cursor).toBe(cursor);
  });

  it("is a usage error with --all and --advance together", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const before = server.seen.length;

    const ran = await worker.as(["inbox", "--all", "--advance"]);

    expect([ran.exit, server.seen.length]).toEqual([EXIT.usage, before]);
    expect(ran.stderr).toContain("--all reads from the start");
  });

  it("prints the notices, the next cursor and whether more may wait as JSON with --json", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const message = await sent(lead, ["--to", worker.position, "--body", "One."]);

    const ran = await worker.as(["inbox", "--json"]);

    const printed: unknown = JSON.parse(ran.stdout);
    expect(printed).toEqual({
      notices: [{ delivery: expect.any(String), message, cursor: expect.any(Number) }],
      returns: [],
      next: expect.any(Number),
      more: false,
    });
  });

  /** Answers every receive with one notice per cursor until `last`, then nothing. */
  function mailUntil(last: number): void {
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/receive")) return undefined;
      const after = Number(bodyOf(seen).after);
      const notices =
        after < last ? [{ delivery: `delivery-${after + 1}`, message: `message-${after + 1}`, cursor: after + 1 }] : [];
      return {
        kind: "answer",
        status: 200,
        body: JSON.stringify({ result: { notices, next: notices.at(-1)?.cursor ?? after } }),
      };
    });
  }

  it("pages until a receive returns nothing, up to the bound: at the bound it needs no more", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const cursor = stateIn(worker.file).cursor;
    // Pages with mail, then the empty one that ends it: the bound's last receive.
    mailUntil(cursor + INBOX_RECEIVES_MAX - 1);
    const before = server.seen.length;

    const ran = await worker.as(["inbox", "--advance"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(callsTo("receive", before)).toHaveLength(INBOX_RECEIVES_MAX);
    expect(ran.stdout.trimEnd().split("\n")).toHaveLength(INBOX_RECEIVES_MAX - 1);
    expect(stateIn(worker.file).cursor).toBe(cursor + INBOX_RECEIVES_MAX - 1);
  });

  it("stops at the bound with mail still coming, and says more may wait", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const cursor = stateIn(worker.file).cursor;
    mailUntil(cursor + INBOX_RECEIVES_MAX);
    const before = server.seen.length;

    const unadvanced = await worker.as(["inbox"]);
    const ran = await worker.as(["inbox", "--advance"]);
    const json = await worker.as(["inbox", "--json"]);
    expect(unadvanced.stderr).toBe(
      `politburo: more mail may wait after cursor ${cursor + INBOX_RECEIVES_MAX}: inbox stops after ${INBOX_RECEIVES_MAX} pages. Run inbox --advance to keep the cursor past them, then run it again.\n`,
    );
    expect(ran.exit).toBe(EXIT.ok);
    expect(callsTo("receive", before)).toHaveLength(2 * INBOX_RECEIVES_MAX + 1);
    expect(ran.stdout.trimEnd().split("\n")).toHaveLength(INBOX_RECEIVES_MAX);
    expect(ran.stderr).toBe(
      `politburo: more mail may wait after cursor ${cursor + INBOX_RECEIVES_MAX}: inbox stops after ${INBOX_RECEIVES_MAX} pages. Run inbox again to read on.\n`,
    );
    expect(stateIn(worker.file).cursor).toBe(cursor + INBOX_RECEIVES_MAX);
    // The next inbox starts where the last stopped, and finds the page after it empty.
    expect(JSON.parse(json.stdout)).toEqual({ notices: [], next: cursor + INBOX_RECEIVES_MAX, more: false });
    // A read from the start stops at the bound too, and reading on from there would not be reading from the saved cursor.
    const all = await worker.as(["inbox", "--all"]);
    expect(all.stderr).toContain(
      `inbox stops after ${INBOX_RECEIVES_MAX} pages. Run inbox without --all to read from the saved cursor.\n`,
    );
  });

  it("keeps no cursor, and ends with the stop code, when a later session's state replaced it meanwhile", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const later = { ...JSON.parse(readFileSync(worker.file, "utf8")), generation: 2, cursor: 0 };
    interceptions.push((seen) => {
      if (seen.path.endsWith("/receive")) writeFileSync(worker.file, JSON.stringify(later), { mode: 0o600 });
      return undefined;
    });

    const ran = await worker.as(["inbox", "--advance"]);

    expect(ran.exit).toBe(EXIT.stop);
    // The stop alone: a line saying no mail waits, before it, would read as the replaced session's to act on.
    expect([ran.stdout, ran.stderr]).toEqual([
      "",
      `politburo: this session must stop (session_replaced): ${REFUSAL_SENTENCES.session_replaced}\n`,
    ]);
    expect(JSON.parse(readFileSync(worker.file, "utf8"))).toEqual(later);
  });

  it("leaves a cursor another command moved further meanwhile, since a cursor never goes back", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const further = { ...JSON.parse(readFileSync(worker.file, "utf8")), cursor: 1_000_000 };
    interceptions.push((seen) => {
      if (seen.path.endsWith("/receive")) writeFileSync(worker.file, JSON.stringify(further), { mode: 0o600 });
      return undefined;
    });

    const ran = await worker.as(["inbox", "--advance"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).not.toBe("");
    expect(stateIn(worker.file).cursor).toBe(1_000_000);
  });

  it("keeps no cursor, and ends with the fault code, when the state was removed meanwhile", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    interceptions.push((seen) => {
      if (seen.path.endsWith("/receive")) rmSync(worker.file);
      return undefined;
    });

    const ran = await worker.as(["inbox", "--advance", "--json"]);

    expect(ran.exit).toBe(EXIT.fault);
    expect(JSON.parse(ran.stderr)).toEqual({ error: { code: "state_not_kept", reason: "state_absent" } });
    expect(() => readFileSync(worker.file)).toThrow();
  });

  // The state keeps no record of how the session reported in, so the advice names both ways.
  it("says, when the cursor cannot be kept, to advance again or to run its join or enrol again, in the form the CLI runs in", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    interceptions.push((seen) => {
      if (seen.path.endsWith("/receive")) rmSync(worker.file);
      return undefined;
    });

    const ran = await worker.as(["inbox", "--advance"], { cli: "npx -y @politburo/cli@1.2.3" });

    expect(ran.exit).toBe(EXIT.fault);
    // The commands it names are in the form the CLI was run in (#373).
    expect(ran.stderr).toBe(
      "politburo: the notices were listed, but the cursor could not be kept (state_absent). Run inbox --advance again, or run npx -y @politburo/cli@1.2.3 join again with the invite this session joined with, or npx -y @politburo/cli@1.2.3 enrol again with the code it enrolled with, whichever way it reported in.\n",
    );
  });

  describe("--unread and the marks of --all (#523)", () => {
    it("lists every notice the session has not acked receipt of, before the saved cursor too, and none it acked", async () => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const worker = await enrol("payments/worker");
      const first = await sent(lead, ["--to", worker.position, "--body", "One."]);
      const second = await sent(lead, ["--to", worker.position, "--body", "Two."]);
      // The cursor moves past both, so inbox without --all lists neither, while neither is acked.
      expect((await worker.as(["inbox", "--advance"])).exit).toBe(EXIT.ok);
      const [one] = await inboxOf(worker, "--all");
      expect((await worker.as(["ack", one ?? ""])).exit).toBe(EXIT.ok);
      const from = server.seen.length;

      const ran = await worker.as(["inbox", "--unread"]);
      const json = await worker.as(["inbox", "--unread", "--json"]);

      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      expect(
        ran.stdout
          .trimEnd()
          .split("\n")
          .map((line) => line.split(" ")[1]),
      ).toEqual([second]);
      expect(ran.stdout).not.toContain(first);
      const listed = z.object({ notices: z.array(z.object({ message: z.string() })) }).parse(JSON.parse(json.stdout));
      expect(listed.notices.map((notice) => notice.message)).toEqual([second]);
      expect(bodyOf(callsTo("list_unacked", from)[0])).toEqual({
        topology: "build",
        after: 0,
        through: Number.MAX_SAFE_INTEGER,
      });
      expect(callsTo("receive", from)).toHaveLength(0);
    });

    it("reads every page the server lists, past the ten pages inbox reads by cursor, each after the last one's next", async () => {
      const { enrol } = await workspace();
      const worker = await enrol("payments/worker");
      const pages = Array.from({ length: INBOX_RECEIVES_MAX + 2 }, (_, index) => ({
        notices: [{ delivery: `delivery-${index}`, message: `message-${index}`, cursor: index + 1 }],
        next: index + 1,
        more: index < INBOX_RECEIVES_MAX + 1,
      }));
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/list_unacked")) return undefined;
        const page = pages.shift();
        return page === undefined ? undefined : { kind: "answer", status: 200, body: JSON.stringify({ result: page }) };
      });
      const from = server.seen.length;

      const ran = await worker.as(["inbox", "--unread"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stdout.trimEnd().split("\n")).toHaveLength(INBOX_RECEIVES_MAX + 2);
      expect(ran.stdout.trimEnd().split("\n").at(-1)).toBe(
        `delivery-${INBOX_RECEIVES_MAX + 1} message-${INBOX_RECEIVES_MAX + 1} ${INBOX_RECEIVES_MAX + 2}`,
      );
      expect(callsTo("list_unacked", from).map((seen) => bodyOf(seen).after)).toEqual(
        Array.from({ length: INBOX_RECEIVES_MAX + 2 }, (_, index) => index),
      );
    });

    it("says so on standard error when nothing is unacked, and ends 0", async () => {
      const { enrol } = await workspace();
      const worker = await enrol("payments/worker");

      const ran = await worker.as(["inbox", "--unread"]);

      expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
        EXIT.ok,
        "",
        "politburo: no mail this session has not acked receipt of.\n",
      ]);
    });

    it("is refused by a server from before #523, naming inbox --all", async () => {
      const { enrol } = await workspace();
      const worker = await enrol("payments/worker");
      interceptions.push((seen) =>
        seen.path.endsWith("/list_unacked")
          ? { kind: "answer", status: 404, body: JSON.stringify({ error: { code: "route_unknown" } }) }
          : undefined,
      );

      const ran = await worker.as(["inbox", "--unread"]);

      expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
      expect(ran.stderr).toBe(
        "politburo: this server cannot list the mail this session has not acked, which came with #523. inbox --all lists every delivery from the start, those already acked too.\n",
      );
    });

    it.each([["--all"], ["--advance"]])("is a usage error with %s, calling nothing", async (flag) => {
      const { enrol } = await workspace();
      const worker = await enrol("payments/worker");
      const from = server.seen.length;

      const ran = await worker.as(["inbox", "--unread", flag]);

      expect([ran.exit, ran.stdout, server.seen.length - from]).toEqual([EXIT.usage, "", 0]);
      expect(ran.stderr).toBe(
        "politburo: --unread lists every notice not acked, whatever the cursor: give it without --all or --advance.\n",
      );
    });

    it("marks under --all each notice the session has not acked receipt of, and no other", async () => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const worker = await enrol("payments/worker");
      await sent(lead, ["--to", worker.position, "--body", "One."]);
      await sent(lead, ["--to", worker.position, "--body", "Two."]);
      const [one, two] = await inboxOf(worker, "--all");
      expect((await worker.as(["ack", one ?? ""])).exit).toBe(EXIT.ok);

      const ran = await worker.as(["inbox", "--all"]);
      const json = await worker.as(["inbox", "--all", "--json"]);

      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      const [acked, unacked] = ran.stdout.trimEnd().split("\n");
      expect(acked?.split(" ")).toHaveLength(3);
      expect([acked?.split(" ")[0], unacked?.split(" ")[0], unacked?.split(" ")[3]]).toEqual([one, two, "not-acked"]);
      expect(JSON.parse(json.stdout).unacked).toEqual([two]);
    });

    it("marks nothing under --all from a server from before #523, and says it cannot tell", async () => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const worker = await enrol("payments/worker");
      await sent(lead, ["--to", worker.position, "--body", "One."]);
      interceptions.push((seen) =>
        seen.path.endsWith("/list_unacked")
          ? { kind: "answer", status: 404, body: JSON.stringify({ error: { code: "route_unknown" } }) }
          : undefined,
      );

      const ran = await worker.as(["inbox", "--all"]);
      const json = await worker.as(["inbox", "--all", "--json"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stdout.trimEnd().split(" ")).toHaveLength(3);
      expect(ran.stderr).toBe(
        "politburo: this server cannot say which deliveries this session has not acked, so none is marked not-acked: take up only those this session has not yet acked as done.\n",
      );
      expect(Object.keys(JSON.parse(json.stdout))).toEqual(["notices", "returns", "next", "more"]);
    });

    it("lists the mail under --all unmarked when only the marks' call fails, and says why", async () => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const worker = await enrol("payments/worker");
      await sent(lead, ["--to", worker.position, "--body", "One."]);
      const [one] = await inboxOf(worker, "--all");
      interceptions.push((seen) =>
        seen.path.endsWith("/list_unacked")
          ? { kind: "answer", status: 500, body: JSON.stringify({ error: { code: "internal" } }) }
          : undefined,
      );

      const ran = await worker.as(["inbox", "--all"]);
      const json = await worker.as(["inbox", "--all", "--json"]);

      expect(ran.exit).toBe(EXIT.ok);
      expect(ran.stdout.trimEnd().split(" ")).toEqual([one, expect.any(String), expect.stringMatching(/^[0-9]+$/)]);
      expect(ran.stderr).toMatch(
        /^politburo: which deliveries this session has not acked could not be listed \(the server failed: .+\), so none is marked not-acked: run inbox --all again to see them marked, or inbox --unread\.\n$/,
      );
      expect(json.exit).toBe(EXIT.ok);
      expect(Object.keys(JSON.parse(json.stdout))).toEqual(["notices", "returns", "next", "more"]);
      expect(JSON.parse(json.stderr)).toEqual({ warning: { code: "unacked_not_listed", reason: expect.any(String) } });
    });

    it("ends under --all with the stop code when the marks' call is told to stop, listing nothing", async () => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const worker = await enrol("payments/worker");
      await sent(lead, ["--to", worker.position, "--body", "One."]);
      interceptions.push((seen) =>
        seen.path.endsWith("/list_unacked")
          ? { kind: "answer", status: 401, body: JSON.stringify({ error: { code: "session_replaced", stop: true } }) }
          : undefined,
      );

      const ran = await worker.as(["inbox", "--all"]);

      expect([ran.exit, ran.stdout]).toEqual([EXIT.stop, ""]);
    });
  });
});

describe("read", () => {
  it("prints the kind, the sender and the reference, then the body, with nothing after it", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const body = "First line.\n\tSecond, with a tab, and no newline at the end";
    await sent(lead, ["--to", worker.position, "--reference", "https://example.org/pulls/7"], { stdin: body });
    const [delivery] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery ?? ""]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      `kind: direct\nfrom: payments/lead (position ${lead.position}, generation 1)\nreference: https://example.org/pulls/7\n\n${body}`,
    );
    expect(bodyOf(callsTo("fetch")[0])).toEqual({ topology: "build", delivery });
    expect(callsTo("fetch")[0]?.headers.authorization).toBe(`Bearer ${worker.token}`);
  });

  it("shows control characters in the body as escapes, keeping tabs and newlines, and says how many on standard error", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position], { stdin: "a\tb\nc\u001b[2J\r\u007f\u0085\u0000 é" });
    const [delivery] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery ?? ""]);

    expect(ran.stdout).toBe(
      `kind: direct\nfrom: payments/lead (position ${lead.position}, generation 1)\n\na\tb\nc\\x1b[2J\\x0d\\x7f\\u0085\\x00 é`,
    );
    // The body ends with no newline, so the line starts on one of its own where the two streams are shown together.
    expect(ran.stderr).toBe(
      "\npolitburo: the body holds 5 characters that do not show as sent, printed as escapes; read --json gives the text exactly.\n",
    );
  });

  it("says one character was escaped in the singular, and starts no blank line after a body that ends with a newline", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position], { stdin: "Hidden\u200b space.\n" });
    const [delivery] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery ?? "", "--ack"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toMatch(/\n\nHidden\\u200b space\.\n$/);
    expect(ran.stderr).toBe(
      "politburo: the body holds 1 character that does not show as sent, printed as escapes; read --json gives the text exactly.\n",
    );
  });

  it("starts no blank line between the escapes' line and a later line on standard error", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position], { stdin: "Hidden\u200b, and no newline" });
    const [delivery = ""] = await inboxOf(worker);
    expect((await worker.as(["ack", delivery])).exit).toBe(EXIT.ok);
    expect((await worker.as(["ack", delivery, "--done"])).exit).toBe(EXIT.ok);

    const ran = await worker.as(["read", delivery, "--ack"]);

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.ok,
      "\npolitburo: the body holds 1 character that does not show as sent, printed as escapes; read --json gives the text exactly.\npolitburo: this message was already acked as done.\n",
    ]);
  });

  it("gives the body exactly with --json, and says nothing of escapes", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const body = "a\u001b[2J\u202e\u{e0041}\u200b\u2028b";
    await sent(lead, ["--to", worker.position], { stdin: body });
    const [delivery] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery ?? "", "--json"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(fetchedAnswer.parse(JSON.parse(ran.stdout)).body).toBe(body);
  });

  it("names a person who sent the message, with no reference line when there is none", async () => {
    const { world, enrol } = await workspace();
    const worker = await enrol("payments/worker");
    resultOf(
      await world.post(
        "send",
        {
          commandId: nextId("send"),
          topology: "build",
          to: { kind: "position", position: worker.position },
          kind: "inform",
          body: "From a person.",
        },
        ADA,
      ),
    );
    const [delivery] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery ?? ""]);

    expect(ran.stdout).toBe("kind: inform\nfrom: person ada\n\nFrom a person.");
  });

  it("makes control characters in the header visible wherever it is printed", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    interceptions.push((seen) =>
      seen.path.endsWith("/fetch")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({ result: fetchedLike({ kind: "person", person: "ada\nreference: x" }) }),
          }
        : undefined,
    );

    const ran = await worker.as(["read", "delivery-1"]);

    expect(ran.stdout).toBe("kind: inform\nfrom: person ada\\x0areference: x\n\nBody.");
  });

  it("prints the whole answer as JSON with --json", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery ?? "", "--json"]);

    expect(JSON.parse(ran.stdout)).toEqual({
      kind: "direct",
      sender: { kind: "position", position: lead.position, generation: 1, key: "payments/lead" },
      stamp: expect.objectContaining({ actedAs: "position", topology: "build" }),
      body: "One.",
    });
  });

  it("escapes DEL and C1 controls in --json as well as C0, so the JSON is the same value with no control in it", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    const body = "a\u001b[2J\u007f\u009b2J\u0085 é";
    await sent(lead, ["--to", worker.position], { stdin: body });
    const [delivery] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery ?? "", "--json"]);

    expect(ran.stdout).not.toMatch(/\p{Cc}(?!$)/u);
    expect(ran.stdout).toContain("\\u007f\\u009b2J\\u0085");
    expect(fetchedAnswer.parse(JSON.parse(ran.stdout)).body).toBe(body);
  });

  it("is a usage error, repeating nothing, for no delivery, two, or one that is not an id", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const before = server.seen.length;

    for (const argv of [["read"], ["read", "d-1", "d-2"], ["read", "pasted.secret"]]) {
      const ran = await worker.as(argv);
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).not.toContain("pasted");
    }
    expect(server.seen.length).toBe(before);
  });

  it("is refused as delivery_unknown for a delivery not in the session's mailbox", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");

    const ran = await worker.as(["read", "nobody-s-delivery"]);

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.refused,
      `politburo: refused: delivery_unknown\n${REFUSAL_SENTENCES.delivery_unknown}\n`,
    ]);
  });

  it("names the sender by its id alone when a server from before #348 gives no key", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const sender = { kind: "position", position: "lead-id", generation: 2 };
    interceptions.push((seen) =>
      seen.path.endsWith("/fetch")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: fetchedLike(sender) }) }
        : undefined,
    );

    const ran = await worker.as(["read", "delivery-1"]);

    expect(ran.stdout).toBe("kind: inform\nfrom: position lead-id (generation 2)\n\nBody.");
  });

  it("makes control characters in the sender's key visible", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const sender = { kind: "position", position: "lead-id", generation: 1, key: "a/b\nreference: x" };
    interceptions.push((seen) =>
      seen.path.endsWith("/fetch")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: fetchedLike(sender) }) }
        : undefined,
    );

    const ran = await worker.as(["read", "delivery-1"]);

    expect(ran.stdout).toBe("kind: inform\nfrom: a/b\\x0areference: x (position lead-id, generation 1)\n\nBody.");
  });
});

describe("read --ack", () => {
  it("prints the message, then acks its receipt, saying nothing more", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery, "--ack"]);

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.ok,
      `kind: direct\nfrom: payments/lead (position ${lead.position}, generation 1)\n\nOne.`,
      "",
    ]);
    const calls = server.seen.slice(-2).map((call) => call.path.split("/").at(-1));
    expect(calls).toEqual(["fetch", "ack_receipt"]);
    expect(bodyOf(callsTo("ack_receipt")[0])).toEqual({ commandId: expect.any(String), topology: "build", delivery });
    // Its receipt is acked: acking it again is refused as acked already.
    expect((await worker.as(["ack", delivery])).stderr).toContain("delivery_receipt_already_acked");
  });

  it("acks nothing when the message could not be printed", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);

    const ran = await worker.as(["read", delivery, "--ack"], { outputClosed: true });

    expect(ran.exit).toBe(EXIT.fault);
    expect(callsTo("ack_receipt")).toEqual([]);
  });

  it("ends as the first did when run again, its receipt acked already, and once the message is done", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);
    expect((await worker.as(["read", delivery, "--ack"])).exit).toBe(EXIT.ok);

    const again = await worker.as(["read", delivery, "--ack"]);
    expect((await worker.as(["ack", delivery, "--done"])).exit).toBe(EXIT.ok);
    const done = await worker.as(["read", delivery, "--ack"]);
    const doneJson = await worker.as(["read", delivery, "--ack", "--json"]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    // A session that lost its context is told an old directive was dealt with,
    // on a line of its own though the body ends without a newline.
    expect([done.exit, done.stderr]).toEqual([EXIT.ok, "\npolitburo: this message was already acked as done.\n"]);
    expect([doneJson.exit, doneJson.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(doneJson.stdout)).toMatchObject({ body: "One." });
    expect(callsTo("ack_receipt")).toHaveLength(4);
  });

  it("says the message was printed when the ack is refused, and ends with the refusal's code", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    await sent(lead, ["--to", worker.position, "--body", "Two.\n"]);
    const [delivery = "", second = ""] = await inboxOf(worker);
    interceptions.push((seen) =>
      seen.path.endsWith("/ack_receipt")
        ? { kind: "answer", status: 409, body: JSON.stringify({ error: { code: "delivery_not_handed_over" } }) }
        : undefined,
    );

    const ran = await worker.as(["read", delivery, "--ack"]);
    const json = await worker.as(["read", delivery, "--ack", "--json"]);
    const ended = await worker.as(["read", second, "--ack"]);

    expect([ran.exit, ran.stdout]).toEqual([
      EXIT.refused,
      `kind: direct\nfrom: payments/lead (position ${lead.position}, generation 1)\n\nOne.`,
    ]);
    // Parted from a body with no newline at its end, so the CLI's words never read as the sender's.
    expect(ran.stderr).toBe(
      `\npolitburo: the message was printed, but its receipt was not acked.\npolitburo: refused: delivery_not_handed_over\n${REFUSAL_SENTENCES.delivery_not_handed_over}\n`,
    );
    expect(ended.stderr).toBe(
      `politburo: the message was printed, but its receipt was not acked.\npolitburo: refused: delivery_not_handed_over\n${REFUSAL_SENTENCES.delivery_not_handed_over}\n`,
    );
    // A failed ack after the message, not a failed fetch.
    expect(json.exit).toBe(EXIT.refused);
    expect(JSON.parse(json.stdout)).toMatchObject({ body: "One." });
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "delivery_not_handed_over", printed: true } });
  });

  // Each ending of a failed ack after the message says it was printed, or a script reads a lost answer as a failed fetch (second review of #351).
  it.each([
    [
      "a stop",
      { kind: "answer", status: 401, body: JSON.stringify({ error: { code: "session_replaced", stop: true } }) },
      EXIT.stop,
      { code: "session_replaced", stop: true, printed: true },
    ],
    [
      "a fault",
      { kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) },
      EXIT.fault,
      { code: "fault", status: 500, reason: expect.any(String), printed: true },
    ],
    ["a network failure", { kind: "drop" }, EXIT.fault, { code: "network", reason: expect.any(String), printed: true }],
  ] as const)(
    "says the message was printed with --json when the ack ends in %s",
    async (_ending, interception, exit, error) => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const worker = await enrol("payments/worker");
      await sent(lead, ["--to", worker.position, "--body", "One."]);
      const [delivery = ""] = await inboxOf(worker);
      interceptions.push((seen) => (seen.path.endsWith("/ack_receipt") ? interception : undefined));

      const json = await worker.as(["read", delivery, "--ack", "--json"]);

      expect(json.exit).toBe(exit);
      expect(JSON.parse(json.stdout)).toMatchObject({ body: "One." });
      const lines = json.stderr.trimEnd().split("\n");
      expect(JSON.parse(lines.at(-1) ?? "")).toMatchObject({ error });
    },
  );
});

function fetchedLike(sender: object): object {
  return {
    kind: "inform",
    sender,
    stamp: {
      actedAs: "person",
      topology: "build",
      topologyVersion: 1,
      person: "ada",
      role: "owner",
      grantKind: "message",
    },
    body: "Body.",
  };
}

describe("ack", () => {
  it("acks receipt, then that the session is done with --done, each under a command id of its own", async () => {
    const { world, enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);

    const receipt = await worker.as(["ack", delivery]);
    const done = await worker.as(["ack", delivery, "--done"]);

    expect([receipt.exit, receipt.stdout]).toEqual([EXIT.ok, `Acked receipt of ${delivery}.\n`]);
    expect([done.exit, done.stdout]).toEqual([EXIT.ok, `Acked ${delivery} as done.\n`]);
    expect(bodyOf(callsTo("ack_receipt")[0])).toEqual({ commandId: receipt.made[0], topology: "build", delivery });
    // `finished` whatever was given, for a server from before #296, which requires an outcome.
    expect(bodyOf(callsTo("ack_processing")[0])).toEqual({
      commandId: done.made[0],
      topology: "build",
      delivery,
      outcome: "finished",
    });
    expect(receipt.made[0]).not.toBe(done.made[0]);
    expect(callsTo("ack_receipt")[0]?.headers.authorization).toBe(`Bearer ${worker.token}`);
    const acks = (await world.log()).filter(
      (event) => event.type === "ReceiptAcked" || event.type === "ProcessingAcked",
    );
    expect(acks.map((event) => [event.type, event.payload])).toEqual([
      ["ReceiptAcked", { generation: 1 }],
      ["ProcessingAcked", { generation: 1 }],
    ]);
  });

  it("prints a done ack as JSON with --json", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);
    await worker.as(["ack", delivery]);

    const ran = await worker.as(["ack", delivery, "--done", "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({ delivery, acked: "done" });
  });

  // An older kit's standing instructions name these, and a session running one must not fail.
  it.each([
    [["--finished"], "processing of {d}: finished", "finished"],
    [["--declined"], "processing of {d}: declined", "declined"],
    [["--blocked"], "processing of {d}: blocked", "blocked"],
  ])("acks with %j, which help no longer names, sending the outcome it prints", async (options, said, outcome) => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);
    await worker.as(["ack", delivery]);

    const ran = await worker.as(["ack", delivery, ...options]);
    const help = await worker.as(["ack", "--help"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.ok, `Acked ${said.replace("{d}", delivery)}.\n`]);
    expect(bodyOf(callsTo("ack_processing").at(-1))).toMatchObject({ outcome });
    expect(help.stdout).toContain("--done");
    expect(help.stdout).not.toMatch(/--finished|--declined|--blocked/);
  });

  // Each old option is sent as its own word, which a server from before #296
  // records, so two given together would leave one unsaid; before #296 the
  // old ones together were refused too.
  it.each([
    ["--done", "--finished"],
    ["--done", "--declined"],
    ["--done", "--blocked"],
    ["--finished", "--declined"],
    ["--finished", "--blocked"],
    ["--declined", "--blocked"],
  ])("is a usage error, calling nothing, for %s and %s together", async (one, other) => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);
    await worker.as(["ack", delivery]);
    const before = server.seen.length;

    const ran = await worker.as(["ack", delivery, one, other]);

    expect([ran.exit, ran.stdout, ran.stderr, server.seen.length]).toEqual([
      EXIT.usage,
      "",
      "politburo: Give at most one of --done, --finished, --declined and --blocked.\n",
      before,
    ]);
  });

  /**
   * How a server from before #296 reads a processing ack, copied from
   * `ackProcessingRequest` at main before this change: strict, with an
   * outcome it requires, so an ack without one is `request_invalid` there.
   */
  const SERVER_BEFORE_296 = z.strictObject({
    commandId: z.string(),
    topology: z.string(),
    delivery: z.string(),
    outcome: z.enum(["finished", "declined", "blocked"]),
  });

  // A CLI from main meets a deployed server older than itself, which records
  // the outcome, so each old option sends the word it prints.
  it.each([
    ["--done", "finished"],
    ["--finished", "finished"],
    ["--declined", "declined"],
    ["--blocked", "blocked"],
  ])("sends with %s a processing ack a server from before #296 reads, naming %s", async (option, outcome) => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);
    await worker.as(["ack", delivery]);

    const ran = await worker.as(["ack", delivery, option]);

    expect(ran.exit).toBe(EXIT.ok);
    const read = SERVER_BEFORE_296.safeParse(JSON.parse(callsTo("ack_processing").at(-1)?.body ?? "null"));
    expect(read.success).toBe(true);
    expect(read.data?.outcome).toBe(outcome);
  });

  // Kept so a script written for a kit before #296 reads what it read then.
  it.each([
    [["--finished"], { acked: "processing", outcome: "finished" }],
    [["--declined"], { acked: "processing", outcome: "declined" }],
    [["--blocked"], { acked: "processing", outcome: "blocked" }],
    [["--done"], { acked: "done" }],
  ])("prints with %j and --json what it printed before #296", async (options, printed) => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);
    await worker.as(["ack", delivery]);

    const ran = await worker.as(["ack", delivery, ...options, "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({ delivery, ...printed });
  });

  it("prints a receipt as JSON with --json", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);

    const ran = await worker.as(["ack", delivery, "--json"]);

    expect(JSON.parse(ran.stdout)).toEqual({ delivery, acked: "receipt" });
  });

  it("is a usage error with a delivery that is not an id", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const before = server.seen.length;

    const notId = await worker.as(["ack", "pasted.secret", "--done"]);

    expect([notId.exit, server.seen.length]).toEqual([EXIT.usage, before]);
    expect(notId.stderr).not.toContain("pasted");
  });

  it("is refused as delivery_receipt_not_acked for done before receipt", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);

    const ran = await worker.as(["ack", delivery, "--done"]);

    expect([ran.exit, ran.stderr]).toEqual([
      EXIT.refused,
      `politburo: refused: delivery_receipt_not_acked\n${REFUSAL_SENTENCES.delivery_receipt_not_acked}\n`,
    ]);
  });

  it("retries an ack whose answer was lost under the same command id, and records one", async () => {
    const { world, enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);
    const before = server.seen.length;
    interceptions.push((_seen, count) => (count === before + 1 ? { kind: "lose" } : undefined));

    const ran = await worker.as(["ack", delivery]);

    expect([ran.exit, ran.waits]).toEqual([EXIT.ok, [1_000]]);
    const calls = callsTo("ack_receipt", before).map(bodyOf);
    expect(calls).toEqual([calls[0], calls[0]]);
    expect((await world.log()).filter((event) => event.type === "ReceiptAcked")).toHaveLength(1);
  });
});

describe("a session's commands", () => {
  const COMMANDS: readonly (readonly string[])[] = [
    ["send", "--to-owners", "--body", "x"],
    ["inbox"],
    ["read", "d-1"],
    ["ack", "d-1"],
  ];

  it.each(COMMANDS)("%s with no state says to join or enrol first", async (...argv) => {
    const ran = await cli(join(root, "nobody"), argv);

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toBe(
      "politburo: No session has reported in here in workspace acme: run politburo join with an invite, or politburo enrol with a code, first.\n",
    );
  });

  // The state keeps no record of how the session reported in, so the advice names both ways.
  it.each(COMMANDS)("%s with state that does not read says to run its join or enrol again", async (...argv) => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    writeFileSync(worker.file, "not json");
    const before = server.seen.length;

    const ran = await worker.as(argv);

    expect([ran.exit, ran.stdout, server.seen.length]).toEqual([EXIT.usage, "", before]);
    expect(ran.stderr).toBe(
      `politburo: The session's state in ${worker.file} cannot be read: run politburo join again with the invite this session joined with, or politburo enrol again with the code it enrolled with, whichever way it reported in.\n`,
    );
  });

  it.each(COMMANDS)("%s with several positions enrolled asks which, and acts as the one named", async (...argv) => {
    const { positionOf, world } = await workspace();
    const home = join(root, "shared");
    for (const key of ["payments/lead", "payments/worker"]) {
      const issued = issuedEnrolmentCodeAnswer.parse(
        resultOf(
          await world.post(
            "issue_enrolment_code",
            { commandId: nextId("issue"), topology: "build", position: positionOf(key) },
            ADA,
          ),
        ),
      );
      secrets.add(issued.code);
      expect((await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: issued.code } })).exit).toBe(EXIT.ok);
    }
    const lead = positionOf("payments/lead");
    const worker = positionOf("payments/worker");
    const before = server.seen.length;

    const unnamed = await cli(home, argv);
    const named = await cli(home, argv, { env: { POLITBURO_POSITION: worker } });
    const flagged = await cli(home, [...argv, "--position", lead]);

    expect(unnamed.exit).toBe(EXIT.usage);
    expect(unnamed.stderr).toBe(
      `politburo: Several positions have reported in here in workspace acme (${[lead, worker].sort().join(", ")}), and none is named, so the CLI cannot tell which is this session's. Name this session's own with --position on each command; if it is not clear which is this session's, tell the person who started it.\n`,
    );
    const tokens = server.seen.slice(before).map((seen) => seen.headers.authorization);
    expect(tokens).toEqual([
      `Bearer ${stateIn(join(home, "sessions", "acme", `${worker}.json`)).sessionToken}`,
      `Bearer ${stateIn(join(home, "sessions", "acme", `${lead}.json`)).sessionToken}`,
    ]);
    expect(named.exit === EXIT.usage || flagged.exit === EXIT.usage).toBe(false);
  });

  it.each(COMMANDS)(
    "%s refuses to send the token to another server than the one it reported in at",
    async (...argv) => {
      const { enrol } = await workspace();
      const worker = await enrol("payments/worker");
      const other = await loopbackServer();
      try {
        const ran = await worker.as(argv, { env: { POLITBURO_URL: other.url } });

        expect(ran.exit).toBe(EXIT.usage);
        expect(ran.stderr).toBe(
          `politburo: This position's session reported in at ${server.url}, not ${other.url}: point POLITBURO_URL or --url at the server it reported in at, or join or enrol for the one they name from a state folder of its own.\n`,
        );
        expect(other.seen).toEqual([]);
      } finally {
        await other.close();
      }
    },
  );

  it.each(COMMANDS)("%s ends with the stop code once a later session holds the position", async (...argv) => {
    const { enrol } = await workspace();
    const first = await enrol("payments/worker", "first");
    await enrol("payments/worker", "second");

    const ran = await first.as(argv);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.stop, ""]);
    expect(ran.stderr).toBe(
      `politburo: this session must stop (session_replaced): ${REFUSAL_SENTENCES.session_replaced}\n`,
    );
  });

  it("ends with the fault code after a fault, having tried three times with one command id", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    const before = server.seen.length;
    interceptions.push(() => ({ kind: "answer", status: 500, body: JSON.stringify({ error: { code: "fault" } }) }));

    const ran = await worker.as(["send", "--to-owners", "--kind", "inform", "--body", "x"]);

    expect([ran.exit, ran.waits, ran.made.length]).toEqual([EXIT.fault, [1_000, 3_000], 1]);
    expect(new Set(callsTo("send", before).map((call) => bodyOf(call).commandId)).size).toBe(1);
    // A re-run is a new command id, so a send does not say running it again is safe.
    expect(ran.stderr).toBe(
      "politburo: the server failed: the server answered 500 fault. The message may have been stored: running send again sends it under a new command id, so check with the recipient first.\n",
    );
    const read = await worker.as(["read", "d-1"]);
    expect(read.stderr).toBe(
      "politburo: the server failed: the server answered 500 fault. Running the command again is safe.\n",
    );
  });
});

describe("a closed output (#285)", () => {
  // Node ends a process whose output went away with 1, a refusal's code, so
  // a script would run a send again that the server had taken.
  it("ends a send with the fault code, names the message sent and says not to send it again", async () => {
    const { world, enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");

    const plain = await lead.as(["send", "--to", worker.position, "--body", "One."], { outputClosed: true });
    const json = await lead.as(["send", "--to", worker.position, "--body", "Two.", "--json"], { outputClosed: true });

    const sentIds = (await world.log())
      .filter((event) => event.type === "MessageStored")
      .map((event) => event.stream.id);
    const [one = "", two = ""] = [...new Set(sentIds)];
    expect([plain.exit, plain.stdout, plain.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: the message ${one} was sent. Do not send it again: running send again sends a second message. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect([json.exit, json.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "output_closed", reason: "EPIPE", message: two } });
    expect(await inboxOf(worker)).toHaveLength(2);
    printedIds.add(one);
    printedIds.add(two);
  });

  it("ends an ack with the fault code, and names what was acked", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    await sent(lead, ["--to", worker.position, "--body", "Two."]);
    const [delivery = "", other = ""] = await inboxOf(worker);

    // Each ending once, the plain and the JSON of each kind, since a delivery takes each kind of ack once.
    const receipt = await worker.as(["ack", delivery], { outputClosed: true });
    const receiptJson = await worker.as(["ack", other, "--json"], { outputClosed: true });
    const processing = await worker.as(["ack", delivery, "--done", "--json"], { outputClosed: true });
    const processingPlain = await worker.as(["ack", other, "--done"], { outputClosed: true });

    expect([receipt.exit, receipt.stdout, receipt.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: the receipt of ${delivery} was acked. Acking its receipt again is refused, with 1; ack it as done, with --done, once you are done with the message. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect([processing.exit, processing.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(receiptJson.stderr)).toEqual({
      error: { code: "output_closed", reason: "EPIPE", delivery: other, acked: "receipt" },
    });
    expect(JSON.parse(processing.stderr)).toEqual({
      error: { code: "output_closed", reason: "EPIPE", delivery, acked: "done" },
    });
    expect([processingPlain.exit, processingPlain.stdout, processingPlain.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: ${other} was acked as done. Acking it as done again is refused, with 1. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect(callsTo("ack_processing")).toHaveLength(2);
    // As the lines say: each kind of ack, run again, is refused.
    expect((await worker.as(["ack", delivery])).exit).toBe(EXIT.refused);
    expect((await worker.as(["ack", other, "--done"])).exit).toBe(EXIT.refused);
  });

  // As main had it before #296: an older kit's option alone says what it said then.
  it("ends an ack given an old option alone with the fault code, and names it as before #296", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    await sent(lead, ["--to", worker.position, "--body", "Two."]);
    const [delivery = "", other = ""] = await inboxOf(worker);
    await worker.as(["ack", delivery]);
    await worker.as(["ack", other]);

    const processing = await worker.as(["ack", delivery, "--finished", "--json"], { outputClosed: true });
    const processingPlain = await worker.as(["ack", other, "--declined"], { outputClosed: true });

    expect([processing.exit, processing.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(processing.stderr)).toEqual({
      error: { code: "output_closed", reason: "EPIPE", delivery, acked: "processing", outcome: "finished" },
    });
    expect([processingPlain.exit, processingPlain.stdout, processingPlain.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: the processing of ${other} was acked. Acking its processing again is refused, with 1. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect(callsTo("ack_processing").map((call) => bodyOf(call).outcome)).toEqual(["finished", "declined"]);
    // As the lines say: each, run again, is refused.
    expect((await worker.as(["ack", delivery, "--finished"])).exit).toBe(EXIT.refused);
    expect((await worker.as(["ack", other, "--declined"])).exit).toBe(EXIT.refused);
  });

  it("ends a read with the fault code, and says reading again reads it again", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const [delivery = ""] = await inboxOf(worker);

    const plain = await worker.as(["read", delivery], { outputClosed: true });
    const json = await worker.as(["read", delivery, "--json"], { outputClosed: true });

    expect([plain.exit, plain.stdout, plain.stderr]).toEqual([
      EXIT.fault,
      "",
      "politburo: the answer could not be written to standard output (EPIPE). Run the command again to print it.\n",
    ]);
    expect([json.exit, json.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "output_closed", reason: "EPIPE" } });
  });

  it("ends an inbox with the fault code and keeps no cursor past notices no one saw, even with --advance", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const worker = await enrol("payments/worker");
    await sent(lead, ["--to", worker.position, "--body", "One."]);
    const before = stateIn(worker.file).cursor;

    const ran = await worker.as(["inbox", "--advance"], { outputClosed: true });

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.fault,
      "",
      "politburo: the answer could not be written to standard output (EPIPE). Run the command again to print it.\n",
    ]);
    expect(stateIn(worker.file).cursor).toBe(before);
    expect(await inboxOf(worker)).toHaveLength(1);
  });

  it("ends an empty inbox as before, since it printed nothing", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");

    const ran = await worker.as(["inbox"], { outputClosed: true });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.ok, ""]);
  });
});

describe("refusals", () => {
  it.each(Object.entries(REFUSAL_SENTENCES))(
    "prints %s as its code with one plain sentence",
    async (code, sentence) => {
      const { enrol } = await workspace();
      const worker = await enrol("payments/worker");
      const answer = Object.entries(REFUSALS).find(([known]) => known === code)?.[1];
      if (answer === undefined) throw new Error(`No status for ${code}`);
      interceptions.push((seen) =>
        seen.path.endsWith("/ack_receipt")
          ? {
              kind: "answer",
              status: answer.status,
              body: JSON.stringify({ error: answer.stop === true ? { code, stop: true } : { code } }),
            }
          : undefined,
      );

      const ran = await worker.as(["ack", "d-1"]);

      expect(sentence).toMatch(/^[A-Z][^\n]*\.$/);
      if (answer.stop === true) {
        // A stop's sentence is printed in the command form the CLI runs in, as a
        // refusal's is, since a closed workspace's names \`join --again\` (#455).
        const npx = "npx -y @politburo/cli@1.2.3";
        const stopped = await worker.as(["ack", "d-1"], { cli: npx });
        expect([ran.exit, ran.stderr]).toEqual([
          EXIT.stop,
          `politburo: this session must stop (${code}): ${sentence}\n`,
        ]);
        expect([stopped.exit, stopped.stderr]).toEqual([
          EXIT.stop,
          `politburo: this session must stop (${code}): ${inCommandForm(sentence, npx)}\n`,
        ]);
      } else {
        expect([ran.exit, ran.stderr]).toEqual([EXIT.refused, `politburo: refused: ${code}\n${sentence}\n`]);
      }
    },
  );

  it("prints a code the table has no sentence for alone", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    for (const code of ["a_newer_servers_code", "constructor"]) {
      interceptions.splice(0, interceptions.length, () => ({
        kind: "answer",
        status: 409,
        body: JSON.stringify({ error: { code } }),
      }));

      const ran = await worker.as(["ack", "d-1"]);

      expect([ran.exit, ran.stderr]).toEqual([EXIT.refused, `politburo: refused: ${code}\n`]);
    }
  });

  // An escape begins a terminal sequence, and so does U+009B, a C1 control;
  // DEL is the one control between them. None reaches what the CLI writes.
  const CONTROLS = ["\u001b", "\u009b", "\u007f"] as const;
  const HOSTILE = `x${CONTROLS.join("")}[2J`;

  it("ends as a fault, writing none of it, when an answer's code holds control characters", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    // A refusal, a stop and a fault.
    for (const status of [409, 401, 500]) {
      for (const json of [false, true]) {
        const error = status === 401 ? { code: HOSTILE, stop: true } : { code: HOSTILE };
        interceptions.splice(0, interceptions.length, () => ({
          kind: "answer",
          status,
          body: JSON.stringify({ error }),
        }));

        const ran = await worker.as(["ack", "d-1", ...(json ? ["--json"] : [])]);

        expect(ran.exit).toBe(EXIT.fault);
        expect(ran.stdout).toBe("");
        expect(ran.stderr).toBe(
          json
            ? `${JSON.stringify({ error: { code: "fault", status, reason: `the server answered ${status} with no error this command reads` } })}\n`
            : `politburo: the server failed: the server answered ${status} with no error this command reads. Running the command again is safe.\n`,
        );
        for (const control of CONTROLS) expect(ran.stderr).not.toContain(control);
      }
    }
  });

  it("writes a refusal's other fields with every control character escaped", async () => {
    const { enrol } = await workspace();
    const worker = await enrol("payments/worker");
    interceptions.push(() => ({
      kind: "answer",
      status: 400,
      body: JSON.stringify({ error: { code: "request_invalid", path: [HOSTILE], current: HOSTILE } }),
    }));

    const plain = await worker.as(["ack", "d-1"]);
    const json = await worker.as(["ack", "d-1", "--json"]);

    const escaped = "x\\u001b\\u009b\\u007f[2J";
    expect([plain.exit, plain.stderr]).toEqual([
      EXIT.refused,
      `politburo: refused: request_invalid {"path":["${escaped}"],"current":"${escaped}"}\n${REFUSAL_SENTENCES.request_invalid}\n`,
    ]);
    expect([json.exit, json.stderr]).toEqual([
      EXIT.refused,
      `{"error":{"path":["${escaped}"],"current":"${escaped}","code":"request_invalid"}}\n`,
    ]);
    // The escapes are JSON's own, so a reader of --json gets the server's text back.
    expect(JSON.parse(json.stderr)).toEqual({ error: { path: [HOSTILE], current: HOSTILE, code: "request_invalid" } });
    for (const control of CONTROLS) expect(plain.stderr + json.stderr).not.toContain(control);
  });

  it("prints the message id a send's answer names with every control character escaped, as a line and under --json (#293)", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push((seen) =>
      seen.path.endsWith("/send")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: { message: HOSTILE, deliveries: [] } }) }
        : undefined,
    );

    const plain = await lead.as(["send", "--to-owners", "--body", "x"]);
    const json = await lead.as(["send", "--to-owners", "--body", "y", "--json"]);

    expect([plain.exit, plain.stdout, plain.stderr]).toEqual([EXIT.ok, "x\\x1b\\u009b\\x7f[2J\n", ""]);
    expect([json.exit, json.stdout, json.stderr]).toEqual([
      EXIT.ok,
      `{"message":"x\\u001b\\u009b\\u007f[2J","deliveries":[]}\n`,
      "",
    ]);
    // The escapes are JSON's own, so a reader of --json gets the server's text back.
    expect(JSON.parse(json.stdout)).toEqual({ message: HOSTILE, deliveries: [] });
    for (const control of CONTROLS) expect(plain.stdout + json.stdout).not.toContain(control);
  });

  it("writes the message id a send's lost answer names with every control character escaped (#285, second review)", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push((seen) =>
      seen.path.endsWith("/send")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: { message: HOSTILE, deliveries: [] } }) }
        : undefined,
    );

    const plain = await lead.as(["send", "--to-owners", "--body", "x"], { outputClosed: true });
    const json = await lead.as(["send", "--to-owners", "--body", "y", "--json"], { outputClosed: true });

    const escaped = "x\\u001b\\u009b\\u007f[2J";
    expect([plain.exit, plain.stdout, plain.stderr]).toEqual([
      EXIT.fault,
      "",
      `politburo: the message x\\x1b\\u009b\\x7f[2J was sent. Do not send it again: running send again sends a second message. Its answer could not be written to standard output (EPIPE).\n`,
    ]);
    expect([json.exit, json.stdout, json.stderr]).toEqual([
      EXIT.fault,
      "",
      `{"error":{"message":"${escaped}","code":"output_closed","reason":"EPIPE"}}\n`,
    ]);
    for (const control of CONTROLS) expect(plain.stderr + json.stderr).not.toContain(control);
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
    // code, the secret part of a code or token, 64 bits each.
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
});
