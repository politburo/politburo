import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedTopologyAnswer, issuedEnrolmentCodeAnswer, issuedRoleInviteAnswer } from "@politburo/core";
import { giveDrain } from "@politburo/core/test-support/draining-session";
import { type Interception, type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-code/exit-code.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";
import { SENT_ROUTE_UNKNOWN } from "./sent.ts";

// Given a lead and a worker that enrolled with the CLI, when the lead sends
// mail and the worker acks some of it, then `sent` lists what the lead sent,
// newest first, a page of at most 20, each delivery with its recipient and
// the state it stands in; `--not-acked` lists only those whose receipt no
// session acked and which did not come back, paged over what it gives; and a
// delivery id lists that one delivery (#348, the owners' third condition).

const ADA_TOKEN = "ada-owner-token-for-tests-only-5e1b7c3d9f";
const ADA = { person: ADA_TOKEN } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
// The server gives at most this many on a page, as `sent --help` says.
const PAGE = 20;

let server: LoopbackServer;
let root: string;
let intercept: ((path: string) => Interception | undefined) | undefined;
let ids = 0;
let outputClosed = false;

beforeEach(async () => {
  outputClosed = false;
  intercept = undefined;
  server = await loopbackServer({ intercept: (seen) => intercept?.(seen.path), now: () => NOW });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  root = mkdtempSync(join(tmpdir(), "politburo-sent-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

async function cli(home: string, argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: { POLITBURO_URL: server.url, POLITBURO_WORKSPACE: "acme", POLITBURO_HOME: home, ...env },
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new Uint8Array()),
    stdout: (text) => {
      stdout += text;
    },
    print: (text) => {
      if (outputClosed) return Promise.resolve({ unwritten: "EPIPE" });
      stdout += text;
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: () => Promise.resolve(),
    now: () => NOW,
    interrupt: new AbortController().signal,
    cli: "politburo",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => {
      ids += 1;
      return `command-${ids}`;
    },
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr };
}

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

type Enrolled = { readonly position: string; readonly home: string };

/** `build` applied by Ada, and a session enrolled with the CLI to each position. */
async function enrolled(): Promise<{ readonly lead: Enrolled; readonly worker: Enrolled }> {
  const world = server.world("acme");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
        { ...ADA, now: NOW },
      ),
    ),
  );
  const enrol = async (key: string): Promise<Enrolled> => {
    const position = applied.positions.find((each) => each.key === key)?.id;
    if (position === undefined) throw new Error(`No position ${key}`);
    const name = key.replace("payments/", "");
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: `issue-${name}`, topology: "build", position },
          { ...ADA, now: NOW },
        ),
      ),
    );
    const home = join(root, name);
    const ran = await cli(home, ["enrol"], { POLITBURO_ENROLMENT_CODE: issued.code });
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    return { position, home };
  };
  return { lead: await enrol("payments/lead"), worker: await enrol("payments/worker") };
}

/** Sends a message from the session and gives back the delivery id send printed. */
async function send(from: Enrolled, argv: readonly string[]): Promise<string> {
  const ran = await cli(from.home, ["send", "--json", ...argv]);
  expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  const { deliveries } = JSON.parse(ran.stdout);
  const delivery: unknown = Array.isArray(deliveries) ? deliveries[0] : undefined;
  if (typeof delivery !== "string") throw new Error(`send printed no delivery: ${ran.stdout}`);
  return delivery;
}

async function ackReceipt(worker: Enrolled, delivery: string): Promise<void> {
  const ran = await cli(worker.home, ["read", delivery, "--ack"]);
  expect(ran.exit).toBe(EXIT.ok);
}

async function ackDone(worker: Enrolled, delivery: string): Promise<void> {
  await ackReceipt(worker, delivery);
  const ran = await cli(worker.home, ["ack", delivery, "--done"]);
  expect(ran.exit).toBe(EXIT.ok);
}

type Listed = { readonly delivery: string; readonly message: string; readonly cursor: number; readonly state: string };

async function sentJson(
  lead: Enrolled,
  argv: readonly string[] = [],
): Promise<{
  readonly sent: readonly Listed[];
  readonly next?: number;
  readonly more: boolean;
}> {
  const ran = await cli(lead.home, ["sent", "--json", ...argv]);
  expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  return JSON.parse(ran.stdout);
}

const sentCalls = (): number => server.seen.filter((seen) => seen.path === "/w/acme/v1/list_sent").length;

describe("sent --message", () => {
  it("shows the recorded team and what became of its copy without listing any pages", async () => {
    const { lead, worker } = await enrolled();
    const sent = await cli(lead.home, ["send", "--to-team", "payments", "--kind", "direct", "--body", "Update"]);
    const [message = "", delivery = ""] = sent.stdout.trim().split("\n");
    const view = () => cli(lead.home, ["sent", "--message", message]);
    expect((await view()).stdout).toBe(
      `message ${message} to team payments\n${delivery} ${message} to payments/worker, the session of generation 1 · not yet handed over\n`,
    );
    await ackDone(worker, delivery);
    expect((await view()).stdout).toContain("done with the message");
    expect((await cli(worker.home, ["sent", "--message", message])).exit).toBe(EXIT.refused);
    expect(sentCalls()).toBe(0);
  });
  it("lets a sending person ask by message id only", async () => {
    await enrolled();
    const person = (args: string[]) =>
      cli(root, [...args, "--as-person", "--topology", "build"], { POLITBURO_OWNER_TOKEN: ADA_TOKEN });
    const sent = await person(["send", "--to-team", "payments", "--kind", "inform", "--body", "Update"]);
    const [message = ""] = sent.stdout.split("\n");
    const answer = await person(["sent", "--message", message, "--json"]);
    expect(answer.exit).toBe(EXIT.ok);
    expect(JSON.parse(answer.stdout)).toMatchObject({
      message,
      to: { kind: "team", team: "payments" },
      deliveries: [{ state: "created" }, { state: "created" }],
    });
    expect(sentCalls()).toBe(0);
  });
});

describe("leaving a group", () => {
  const endings = ["hand_over", "owner_ended", "drain", "terminate"];
  it.each(endings)("reports all unfinished mail after %s", async (ending) => {
    const reason = ending === "drain" || ending === "hand_over" ? "hand_over" : "owner_ended";
    const { lead } = await enrolled();
    const world = server.world("acme");
    const document = { ...TEAM, teams: { payments: { ...TEAM.teams.payments, pool: { role: "worker", up_to: 1 } } } };
    const owner = { ...ADA, now: NOW };
    resultOf(
      await world.post("apply_topology", { commandId: "add", topology: "build", baseVersion: 1, document }, owner),
    );
    const issue = await world.post(
      "issue_role_invite",
      { commandId: "invite", topology: "build", group: "payments/pool" },
      owner,
    );
    const { code } = issuedRoleInviteAnswer.parse(resultOf(issue));
    const home = join(root, "pool");
    const joined = await cli(home, ["enrol"], { POLITBURO_ENROLMENT_CODE: code });
    expect(joined.exit).toBe(EXIT.ok);
    const creation = (await world.log()).filter((e) => e.type === "PositionCreated").at(-1);
    const key = creation?.payload.key;
    if (creation === undefined || typeof key !== "string" || !key.startsWith("payments/pool."))
      throw new Error("Missing group key");
    const member = { home, position: creation.stream.id };
    await send(member, ["--to", lead.position, "--kind", "inform", "--body", "Ready."]);
    const direct = () => send(lead, ["--to", key, "--body", "Review this."]);
    const taken = await direct();
    const waiting = await direct();
    const named = await send(lead, ["--to", member.position, "--session", "1", "--body", "Session only."]);
    const done = await direct();
    await ackReceipt(member, taken);
    await ackReceipt(member, named);
    await ackDone(member, done);
    const manage = (args: string[]) => cli(join(root, "owner"), args, { POLITBURO_OWNER_TOKEN: ADA_TOKEN });
    let end: Ran;
    if (ending === "hand_over") end = await cli(home, ["hand-over"]);
    else if (ending === "owner_ended") end = await manage(["end-session", key, "--topology", "build"]);
    else {
      const file = join(root, "removed.json");
      writeFileSync(file, JSON.stringify(TEAM));
      const options = ending === "terminate" ? ["--terminate", key] : [];
      const plan = await manage(["plan", file, ...options]);
      expect(plan.stdout).toContain(`${key} removed, a session bound`);
      expect(plan.stdout).toContain(ending === "terminate" ? "3 deliveries open going back" : "all unfinished mail");
      const hash = /Plan hash: ([a-f0-9]{64})/.exec(plan.stdout)?.[1];
      if (!hash) throw new Error("Expected the removal plan hash");
      end = await manage(["apply", file, "--base-version", "2", "--plan-hash", hash, ...options]);
      expect([end.exit, end.stderr]).toEqual([EXIT.ok, ""]);
      if (ending === "drain") end = await cli(home, ["hand-over"]);
      else expect(end.stdout).toContain(`Terminated: ${key}`);
    }
    expect([end.exit, end.stderr]).toEqual([EXIT.ok, ""]);
    const inbox = await cli(lead.home, ["inbox", "--all"]);
    const listed = await sentJson(lead);
    for (const delivery of [taken, waiting, named]) {
      expect(inbox.stdout).toContain(delivery);
      const fetched = await cli(lead.home, ["fetch-return", delivery, "--json"]);
      expect(fetched.exit).toBe(EXIT.ok);
      expect(JSON.parse(fetched.stdout)).toMatchObject({
        delivery,
        generation: 1,
        reason,
        taken: delivery !== waiting,
      });
      const row = listed.sent.find((entry) => entry.delivery === delivery);
      const detail = await cli(lead.home, ["sent", "--message", row?.message ?? ""]);
      const single = await cli(lead.home, ["sent", delivery]);
      expect(detail.exit).toBe(EXIT.ok);
      expect(single.stdout).toContain("returned from generation 1 · returned:");
      expect(detail.stdout).toContain(`${single.stdout.trim()} · receipt ${delivery === waiting ? "not " : ""}acked`);
      expect(row).toMatchObject({
        state: "returned",
        reason,
        recipient: { generation: 1 },
      });
    }
    expect(inbox.stdout).not.toContain(done);
    const returns = (await world.log()).filter((e) => e.type === "DeliveryReturned");
    expect(returns).toHaveLength(3);
    for (const event of returns)
      expect(event).toMatchObject({
        v: 4,
        payload: {
          recipient: {
            kind: event.stream.id === named ? "session" : "group_position",
            generation: 1,
            reason,
            taken: event.stream.id !== waiting,
          },
        },
      });
  });
});

describe("sent", () => {
  it("lists what the session sent, newest first, one line each with its recipient's key and its state in words", async () => {
    const { lead, worker } = await enrolled();
    const first = await send(lead, [
      "--to",
      worker.position,
      "--body",
      "Take the bug.",
      "--reference",
      "https://example.org/issues/7",
    ]);
    const second = await send(lead, ["--to", worker.position, "--body", "And this one."]);
    const third = await send(lead, ["--to-owners", "--body", "Stuck."]);
    await ackReceipt(worker, first);
    await ackDone(worker, second);
    const listed = await sentJson(lead);

    const ran = await cli(lead.home, ["sent"]);

    const message = (delivery: string): string => {
      const found = listed.sent.find((each) => each.delivery === delivery);
      if (found === undefined) throw new Error(`Not listed: ${delivery}`);
      return found.message;
    };
    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: [
        `${third} ${message(third)} to the topology owners · not yet handed over`,
        `${second} ${message(second)} to payments/worker · done with the message`,
        `${first} ${message(first)} to payments/worker · receipt acked · https://example.org/issues/7`,
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  it("prints the server's answer whole as JSON", async () => {
    const { lead, worker } = await enrolled();
    const delivery = await send(lead, ["--to", worker.position, "--body", "Take the bug."]);

    const listed = await sentJson(lead);

    expect(listed).toEqual({
      sent: [
        {
          delivery,
          message: expect.any(String),
          cursor: expect.any(Number),
          kind: "direct",
          recipient: { kind: "position", position: worker.position, key: "payments/worker" },
          state: "created",
        },
      ],
      next: listed.sent[0]?.cursor,
      more: false,
    });
  });

  it("shows a delivery that came back as returned, with the reason", async () => {
    const { lead, worker } = await enrolled();
    const delivery = await send(lead, ["--to", worker.position, "--body", "Take the bug."]);
    await giveDrain(server.world("acme"), { lead: lead.position, worker: worker.position, generation: 1 }, NOW);
    expect((await cli(worker.home, ["hand-over"])).exit).toBe(EXIT.ok);
    expect((await cli(lead.home, ["fetch-charter"])).exit).toBe(EXIT.ok);

    const ran = await cli(lead.home, ["sent", delivery]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toMatch(
      new RegExp(
        `^${delivery} \\S+ to payments/worker · returned: its position handed over with its receipt not acked\\n$`,
      ),
    );
    expect(await sentJson(lead, ["--not-acked"])).toEqual({ sent: [], more: false });
  });

  it("says on standard error when more follow and how to list them, and lists them from the cursor it names", async () => {
    const { lead, worker } = await enrolled();
    const sent: string[] = [];
    for (let each = 0; each <= PAGE; each += 1) {
      sent.push(await send(lead, ["--to", worker.position, "--kind", "direct", "--body", `Message ${each}.`]));
    }

    const first = await cli(lead.home, ["sent"]);
    const firstJson = await sentJson(lead);
    const second = await cli(lead.home, ["sent", "--before", String(firstJson.next)]);

    expect(first.exit).toBe(EXIT.ok);
    expect(first.stdout.split("\n").filter((line) => line !== "")).toHaveLength(PAGE);
    expect(first.stderr).toBe(
      `politburo: more follow: run sent --before ${firstJson.next}, with the other options you gave, for the next page.\n`,
    );
    expect(second.exit).toBe(EXIT.ok);
    expect(second.stdout.split(" ")[0]).toBe(sent[0]);
    expect(second.stderr).toBe("");
  }, 60_000);

  it("with --not-acked lists only what waits for a receipt, paged over what it gives", async () => {
    const { lead, worker } = await enrolled();
    const waiting: string[] = [];
    // An acked delivery before, between and after the waiting ones, so a page filtered after one read would come up short.
    await ackReceipt(worker, await send(lead, ["--to", worker.position, "--body", "Acked first."]));
    for (let each = 0; each <= PAGE; each += 1) {
      waiting.push(await send(lead, ["--to", worker.position, "--body", `Waiting ${each}.`]));
      if (each === 3) await ackDone(worker, await send(lead, ["--to", worker.position, "--body", "Done between."]));
    }
    await ackReceipt(worker, await send(lead, ["--to", worker.position, "--body", "Acked last."]));

    const first = await cli(lead.home, ["sent", "--not-acked"]);
    const firstJson = await sentJson(lead, ["--not-acked"]);
    const secondJson = await sentJson(lead, ["--not-acked", "--before", String(firstJson.next)]);
    const end = await cli(lead.home, ["sent", "--not-acked", "--before", String(secondJson.sent.at(-1)?.cursor)]);

    expect(firstJson.sent.map((each) => each.delivery)).toEqual(waiting.slice(1).reverse());
    expect(firstJson.more).toBe(true);
    expect(first.stderr).toBe(
      `politburo: more follow: run sent --not-acked --before ${firstJson.next}, with the other options you gave, for the next page.\n`,
    );
    expect(secondJson).toEqual({
      sent: [expect.objectContaining({ delivery: waiting[0] })],
      next: expect.any(Number),
      more: false,
    });
    expect(end).toEqual({
      exit: EXIT.ok,
      stdout: "",
      stderr: "politburo: nothing this session sent with its receipt not acked comes before that cursor.\n",
    });
  }, 60_000);

  it("says when the session sent nothing, and when nothing it sent waits", async () => {
    const { lead, worker } = await enrolled();

    const none = await cli(lead.home, ["sent"]);
    // Said before anything is sent too, where "every delivery … acked" would read as word that mail arrived.
    const noneSentWaits = await cli(lead.home, ["sent", "--not-acked"]);
    await ackReceipt(worker, await send(lead, ["--to", worker.position, "--body", "Acked."]));
    const noneWaits = await cli(lead.home, ["sent", "--not-acked"]);
    const noneBefore = await cli(lead.home, ["sent", "--before", "1"]);

    expect(none).toEqual({
      exit: EXIT.ok,
      stdout: "",
      stderr: "politburo: no mail sent: this session has sent none.\n",
    });
    expect(noneSentWaits).toEqual(noneWaits);
    expect(noneWaits).toEqual({
      exit: EXIT.ok,
      stdout: "",
      stderr: "politburo: nothing this session sent waits for its receipt to be acked.\n",
    });
    expect(noneBefore).toEqual({
      exit: EXIT.ok,
      stdout: "",
      stderr: "politburo: nothing this session sent comes before that cursor.\n",
    });
  });

  it("finds a delivery where its refusal says to look, and not by the id plain send prints", async () => {
    const { lead, worker } = await enrolled();
    const plain = await cli(lead.home, ["send", "--to", worker.position, "--body", "Take the bug."]);
    const message = plain.stdout.trim();

    // The sentence names sent's first field and send --json's deliveries; plain send gives a message's id.
    const listed = (await cli(lead.home, ["sent"])).stdout.split(" ")[0];
    const sentJsonId = await send(lead, ["--to", worker.position, "--body", "Take another."]);
    const byMessage = await cli(lead.home, ["sent", message]);

    expect(plain.exit).toBe(EXIT.ok);
    expect(byMessage.exit).toBe(EXIT.refused);
    expect(byMessage.stderr).toContain("plain send prints the message's id, not a delivery's");
    expect((await sentJson(lead, [listed ?? ""])).sent).toEqual([expect.objectContaining({ message })]);
    expect((await sentJson(lead, [sentJsonId])).sent).toEqual([expect.objectContaining({ delivery: sentJsonId })]);
  });

  it("lists one delivery by its id, and refuses one the session did not send in its own words", async () => {
    const { lead, worker } = await enrolled();
    const mine = await send(lead, ["--to", worker.position, "--body", "Take the bug."]);
    const theirs = await send(worker, ["--to", lead.position, "--kind", "inform", "--body", "On it."]);

    const one = await sentJson(lead, [mine]);
    const refused = await cli(lead.home, ["sent", theirs]);
    const nobodys = await cli(lead.home, ["sent", "d-made-by-nobody"]);

    expect(one).toEqual({ sent: [expect.objectContaining({ delivery: mine })], more: false });
    // Another position's and one nobody made are refused alike, so the answer says no id is real (#348, condition 2).
    expect(nobodys).toEqual(refused);
    expect(refused).toEqual({
      exit: EXIT.refused,
      stdout: "",
      stderr:
        "politburo: refused: delivery_unknown\nThis session sent no delivery with that id: check the id, which sent lists first on each line and send --json gives under deliveries; plain send prints the message's id, not a delivery's. Mail an earlier session of this position sent is not this session's to list.\n",
    });
  });

  it("says a server from before #348 has no route for sent mail", async () => {
    const { lead } = await enrolled();
    intercept = (path) =>
      path === "/w/acme/v1/list_sent"
        ? { kind: "answer", status: 404, body: JSON.stringify({ error: { code: "route_unknown" } }) }
        : undefined;

    const ran = await cli(lead.home, ["sent"]);

    expect(ran).toEqual({
      exit: EXIT.refused,
      stdout: "",
      stderr: `politburo: refused: route_unknown\n${SENT_ROUTE_UNKNOWN}\n`,
    });
  });

  it("ends with the fault code when its answer cannot be written, and says nothing of more", async () => {
    const { lead, worker } = await enrolled();
    const page = {
      sent: [
        {
          delivery: "d-2",
          message: "m-2",
          cursor: 9,
          kind: "direct",
          recipient: { kind: "position", position: worker.position },
          state: "created",
        },
      ],
      next: 9,
      more: true,
    };
    intercept = (path) =>
      path === "/w/acme/v1/list_sent"
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: page }) }
        : undefined;
    const open = await cli(lead.home, ["sent"]);
    outputClosed = true;

    const ran = await cli(lead.home, ["sent"]);

    expect(open.stderr).toBe(
      "politburo: more follow: run sent --before 9, with the other options you gave, for the next page.\n",
    );
    expect(ran.exit).toBe(EXIT.fault);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).not.toContain("more follow");
  });

  it("gives each state and each reason in words, and a state or reason it does not know as the server gave it", async () => {
    const { lead } = await enrolled();
    const listed = (rows: readonly (readonly [string, string | undefined])[]) => ({
      sent: rows.map(([state, reason], index) => ({
        delivery: `d-${index}`,
        message: `m-${index}`,
        cursor: index + 1,
        kind: "direct",
        recipient: { kind: "position", position: "p-1", key: "payments/worker" },
        state,
        ...(reason === undefined ? {} : { reason }),
      })),
      more: false,
    });
    intercept = (path) =>
      path === "/w/acme/v1/list_sent"
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: listed([
                ["created", undefined],
                ["handed_over", undefined],
                ["receipt_acked", undefined],
                ["done", undefined],
                ["returned", "hand_over"],
                ["returned", "owner_ended"],
                ["returned", "no_session"],
                ["returned", "drain_expired"],
                ["returned", "a_later_reason"],
                ["a_later_state", undefined],
                ["constructor", "toString"],
                ["returned", "collection_expired"],
              ]),
            }),
          }
        : undefined;

    const ran = await cli(lead.home, ["sent"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: [
        "d-0 m-0 to payments/worker · not yet handed over",
        "d-1 m-1 to payments/worker · handed over",
        "d-2 m-2 to payments/worker · receipt acked",
        "d-3 m-3 to payments/worker · done with the message",
        "d-4 m-4 to payments/worker · returned: its position handed over with its receipt not acked",
        "d-5 m-5 to payments/worker · returned: an owner or admin of the topology ended its position's drain with its receipt not acked",
        "d-6 m-6 to payments/worker · returned: an apply removed its position, which no session held",
        "d-7 m-7 to payments/worker · returned: its position's drain ran out of time with its receipt not acked",
        "d-8 m-8 to payments/worker · returned: a_later_reason",
        "d-9 m-9 to payments/worker · a_later_state",
        "d-10 m-10 to payments/worker · constructor: toString",
        "d-11 m-11 to payments/worker · returned: time to collect the message ran out before receipt was acked",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  it("names the session and mentions receipt only for collection expiry", async () => {
    const { lead } = await enrolled();
    const rows: readonly (readonly [string, string | undefined, string | undefined])[] = [
      ["created", undefined, "payments/worker"],
      ["returned", "session_replaced", "payments/worker"],
      ["returned", "hand_over", "payments/worker"],
      ["returned", "owner_ended", undefined],
      ["returned", "drain_expired", "payments/worker"],
      ["returned", "a_later_reason", "payments/worker"],
      ["returned", "replaced", "payments/worker"],
      ["returned", "collection_expired", "payments/worker"],
    ];
    intercept = (path) =>
      path === "/w/acme/v1/list_sent"
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                sent: rows.map(([state, reason, key], index) => ({
                  delivery: `d-${index}`,
                  message: `m-${index}`,
                  cursor: index + 1,
                  kind: "direct",
                  recipient: {
                    kind: "position",
                    position: "p-1",
                    ...(key === undefined ? {} : { key }),
                    generation: index + 1,
                  },
                  state,
                  ...(reason === undefined ? {} : { reason }),
                })),
                more: false,
              },
            }),
          }
        : undefined;

    const ran = await cli(lead.home, ["sent"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: [
        "d-0 m-0 to payments/worker, the session of generation 1 · not yet handed over",
        "d-1 m-1 to payments/worker, the session of generation 2 · returned: a later session took its position before the session it was sent to was done with it",
        "d-2 m-2 to payments/worker, returned from generation 3 · returned: its position handed over before processing was acked",
        "d-3 m-3 to position p-1, returned from generation 4 · returned: an owner or admin of the topology ended the session before processing was acked",
        "d-4 m-4 to payments/worker, returned from generation 5 · returned: its position's drain ran out of time before processing was acked",
        "d-5 m-5 to payments/worker, returned from generation 6 · returned: a_later_reason",
        "d-6 m-6 to payments/worker, returned from generation 7 · returned: its position was replaced before processing was acked",
        "d-7 m-7 to payments/worker, returned from generation 8 · returned: time to collect the message ran out before receipt was acked",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  it("names the session a send --session went to, as the server lists it", async () => {
    const { lead, worker } = await enrolled();
    await send(lead, ["--to", worker.position, "--session", "1", "--body", "Only for you."]);

    const ran = await cli(lead.home, ["sent"]);

    expect(ran.stdout).toMatch(/ to payments\/worker, the session of generation 1 · not yet handed over\n$/);
  });

  it("asks for the recipient's name, and names a position by its id when the server gives no key", async () => {
    const { lead, worker } = await enrolled();
    await send(lead, ["--to", worker.position, "--body", "Take the bug."]);
    const named = await cli(lead.home, ["sent"]);
    intercept = (path) =>
      path === "/w/acme/v1/list_sent"
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                sent: [
                  {
                    delivery: "d-1",
                    message: "m-1",
                    cursor: 3,
                    kind: "direct",
                    recipient: { kind: "position", position: worker.position },
                    state: "created",
                  },
                ],
                more: false,
              },
            }),
          }
        : undefined;

    const unnamed = await cli(lead.home, ["sent"]);

    expect(named.stdout).toMatch(/ to payments\/worker · not yet handed over\n$/);
    expect(server.seen.find((seen) => seen.path === "/w/acme/v1/list_sent")?.headers["politburo-names"]).toBe("reads");
    expect(unnamed.stdout).toBe(`d-1 m-1 to position ${worker.position} · not yet handed over\n`);
  });

  it("shows every control character in the server's text as an escape, on a line and in JSON", async () => {
    const { lead, worker } = await enrolled();
    const listed = {
      sent: [
        {
          delivery: "d-1",
          message: "m-1",
          cursor: 7,
          kind: "direct",
          recipient: { kind: "position", position: worker.position },
          state: "returned",
          reason: "hand\u001b[31mover",
          reference: "https://example.org/\u009b2J\u007f",
        },
      ],
      next: 7,
      more: false,
    };
    intercept = (path) =>
      path === "/w/acme/v1/list_sent"
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: listed }) }
        : undefined;

    const plain = await cli(lead.home, ["sent"]);
    const json = await cli(lead.home, ["sent", "--json"]);

    expect(plain).toEqual({
      exit: EXIT.ok,
      stdout: `d-1 m-1 to position ${worker.position} · returned: hand\\x1b[31mover · https://example.org/\\u009b2J\\x7f\n`,
      stderr: "",
    });
    expect(json.exit).toBe(EXIT.ok);
    expect(json.stdout.endsWith("\n") && json.stdout.slice(0, -1)).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(json.stdout)).toEqual(listed);
  });

  it.each([
    [["sent", "delivery-1", "--not-acked"], "A delivery id names one delivery"],
    [["sent", "delivery-1", "--before", "3"], "A delivery id names one delivery"],
    [["sent", "--before", "0"], "--before takes a cursor"],
    [["sent", "--before", "x1"], "--before takes a cursor"],
    [["sent", "--before", "99999999999999999999"], "--before takes a cursor"],
    [["sent", "not a delivery id!"], "That is not a delivery id"],
    [["sent", "one", "two"], "at most one argument"],
    [["sent", "--as-person"], "--as-person requires --message"],
    [["sent", "--message", "one", "--message", "two"], "Give --message alone"],
    [["sent", "--message", "invalid id!"], "message id"],
    [["sent", "delivery", "--message", "message"], "Give --message alone"],
    [["sent", "--message", "message", "--not-acked"], "Give --message alone"],
    [["sent", "--message", "message", "--before", "1"], "Give --message alone"],
  ])("refuses %j as a usage error before any call", async (argv, said) => {
    const { lead } = await enrolled();
    const before = sentCalls();

    const ran = await cli(lead.home, argv);

    expect(ran.exit).toBe(EXIT.usage);
    expect(ran.stderr).toContain(said);
    expect(ran.stderr).not.toContain("not a delivery id!");
    expect(sentCalls()).toBe(before);
  });
});
