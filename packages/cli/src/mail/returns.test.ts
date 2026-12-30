import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appliedTopologyAnswer,
  INBOX_PAGE_MAX,
  issuedEnrolmentCodeAnswer,
  RETURNS_HEADER,
  SESSIONS_HEADER,
  SESSIONS_READS,
  Secret,
  topologyName,
} from "@politburo/core";
import { giveDrain } from "@politburo/core/test-support/draining-session";
import { type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { workspaceId } from "../configuration/configuration.ts";
import { waitingLines } from "../enrol/enrol.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { inviteText } from "../invite/invite.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";
import { FETCH_RETURN_ROUTE_UNKNOWN } from "./fetch-return.ts";
import { INBOX_RECEIVES_MAX } from "./inbox.ts";

// Given a lead that directed a worker whose position then drained, when the
// worker hands over without having acked receipt, then the message comes back
// to the lead's mailbox, and the lead's CLI says so: listen and inbox print a
// line for it among the notices, enrol lists it, and fetch-return prints it.
// The listener's and enrol's lines say only that the message came back, and
// fetch-return says why and what was seen of its receipt (#259, #360). A server from before returns, which reads no header and
// has no route for them, leaves every command as it was.

const ADA_TOKEN = "ada-owner-token-for-tests-only-5e1b7c3d9f";
const ADA = { person: ADA_TOKEN } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const NOW = Date.UTC(2026, 11, 24, 9, 0, 0);

let server: LoopbackServer;
let root: string;
let ids = 0;
let codes = 0;
let proxy: Proxy;
/** The server's clock, which a test moves on a minute after each thirty sends, the bound on one sender's deliveries in a minute. */
let serverNow = NOW;

beforeEach(async () => {
  serverNow = NOW;
  server = await loopbackServer({ now: () => serverNow });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  proxy = await proxyTo(server);
  root = mkdtempSync(join(tmpdir(), "politburo-returns-"));
});
afterEach(async () => {
  await proxy.close();
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

async function cli(
  home: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
  output: "open" | "closed" = "open",
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: proxy.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: home,
      POLITBURO_TOPOLOGY: "build",
      ...env,
    },
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new Uint8Array()),
    stdout: (text) => {
      stdout += text;
    },
    print: (text) => {
      if (output === "closed") return Promise.resolve({ unwritten: "EPIPE" });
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

/** `build` applied by Ada, and a session enrolled with the CLI to each position, and the worker draining. */
async function enrolled(
  ...drainEndsBy: [] | [number]
): Promise<{ readonly lead: Enrolled; readonly worker: Enrolled }> {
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
  const idOf = (key: string): string => {
    const found = applied.positions.find((each) => each.key === key)?.id;
    if (found === undefined) throw new Error(`No position ${key}`);
    return found;
  };
  const lead = { position: idOf("payments/lead"), home: join(root, "lead") };
  const worker = { position: idOf("payments/worker"), home: join(root, "worker") };
  for (const each of [lead, worker]) {
    const ran = await enrol(each);
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  }
  await giveDrain(
    world,
    {
      lead: lead.position,
      worker: worker.position,
      generation: 1,
      ...(drainEndsBy.length === 0 ? {} : { drainEndsBy: drainEndsBy[0] }),
    },
    NOW,
  );
  return { lead, worker };
}

/**
 * `build` applied by Ada with three workers, a session enrolled with the CLI
 * to each position, every worker draining, and then `count` messages from the
 * lead spread over the three and handed back by each worker's hand-over: no
 * worker is sent more than the 50 untaken one position may leave with another
 * (#381), so the lead's returns can run past a page.
 */
async function returnedPastAPage(count: number): Promise<{ readonly lead: Enrolled }> {
  const world = server.world("acme");
  const more = ["worker-2", "worker-3"];
  const document = {
    topology: "build",
    teams: {
      payments: { ...TEAM.teams.payments, ...Object.fromEntries(more.map((name) => [name, { role: "worker" }])) },
    },
  };
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document },
        { ...ADA, now: NOW },
      ),
    ),
  );
  const idOf = (key: string): string => {
    const found = applied.positions.find((each) => each.key === key)?.id;
    if (found === undefined) throw new Error(`No position ${key}`);
    return found;
  };
  const lead = { position: idOf("payments/lead"), home: join(root, "lead") };
  const workers = ["worker", ...more].map((name) => ({
    name,
    position: idOf(`payments/${name}`),
    home: join(root, name),
  }));
  for (const each of [lead, ...workers]) {
    const ran = await enrol(each);
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  }
  const [first, ...others] = workers;
  if (first === undefined) throw new Error("There are three workers");
  await giveDrain(
    world,
    {
      lead: lead.position,
      worker: first.position,
      generation: 1,
      alsoDraining: others.map((each) => ({ name: each.name, id: each.position, generation: 1 })),
    },
    NOW,
  );
  for (let sent = 0; sent < count; sent += 1) {
    if (sent > 0 && sent % 30 === 0) serverNow += 60_000;
    const to = workers[sent % workers.length];
    if (to === undefined) throw new Error("There are three workers");
    const ran = await cli(lead.home, ["send", "--to", to.position, "--body", `Message ${sent}.`]);
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
  }
  for (const each of workers) expect((await cli(each.home, ["hand-over"])).exit).toBe(EXIT.ok);
  return { lead };
}

/** Joins a session to the position with an invite holding a code of its own. */
async function joinAs(session: Enrolled): Promise<Ran> {
  codes += 1;
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await server
        .world("acme")
        .post(
          "issue_enrolment_code",
          { commandId: `issue-${codes}`, topology: "build", position: session.position },
          { ...ADA, now: NOW },
        ),
    ),
  );
  const workspace = workspaceId("acme");
  const topology = topologyName("build");
  if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
  const text = inviteText({
    server: { base: proxy.url, workspace: workspace.value },
    topology: topology.value,
    code: new Secret(issued.code),
  });
  return cli(session.home, ["join", text.reveal()]);
}

/** Enrols a session to the position with a code of its own, so each call is a report-in of a new session. */
async function enrol(session: Enrolled, argv: readonly string[] = []): Promise<Ran> {
  return enrolWith(session, await codeFor(session), argv);
}

/** Enrols with the code given, so a second call with the same code gives the same session back. */
function enrolWith(
  session: Enrolled,
  code: string,
  argv: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): Promise<Ran> {
  return cli(session.home, ["enrol", ...argv], { ...env, POLITBURO_ENROLMENT_CODE: code });
}

/** A code of its own for the session's position. */
async function codeFor(session: Enrolled): Promise<string> {
  codes += 1;
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await server
        .world("acme")
        .post(
          "issue_enrolment_code",
          { commandId: `issue-${codes}`, topology: "build", position: session.position },
          { ...ADA, now: NOW },
        ),
    ),
  );
  return issued.code;
}

/** The lead directs the worker, and the worker hands over without acking it, so the message comes back. */
async function returnedToLead(body = "Take the payments bug."): Promise<{
  readonly lead: Enrolled;
  readonly worker: Enrolled;
}> {
  const { lead, worker } = await enrolled();
  const sent = await cli(lead.home, ["send", "--to", worker.position, "--body", body]);
  expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);
  const handed = await cli(worker.home, ["hand-over"]);
  expect(handed.exit).toBe(EXIT.ok);
  // The drain gave the lead a charter of version 2; kept, listen prints only mail.
  expect((await cli(lead.home, ["fetch-charter"])).exit).toBe(EXIT.ok);
  return { lead, worker };
}

/** Ada sends the lead a message, after anything that came back. */
async function fromAda(lead: Enrolled): Promise<void> {
  const sent = await cli(join(root, "ada"), ["send", "--as-person", "--to", lead.position, "--body", "Hello."], {
    POLITBURO_OWNER_TOKEN: ADA_TOKEN,
  });
  expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);
}

type Return = { readonly delivery: string; readonly message: string; readonly cursor: number };

async function returnsOf(lead: Enrolled): Promise<readonly Return[]> {
  const listed = await cli(lead.home, ["inbox", "--all", "--json"]);
  expect(listed.exit).toBe(EXIT.ok);
  const { returns } = JSON.parse(listed.stdout);
  return returns;
}

// True of every return, a message sent to one session that it had acked
// receipt of included (#360), so the line says nothing of the receipt.
const RETURN_SENTENCE = "this message came back; read why with the fetch-return command";

describe("read --ack while the position drains (#348)", () => {
  // The fetch's answer says the position drains, so read --ack prints the
  // message and acks nothing: mail no session acked receipt of goes back to
  // its sender at the hand-over, and only the session can tell which it will
  // deal with.
  const NOT_ACKED =
    "politburo: this position is being removed, so read --ack acked nothing. Mail whose receipt no session has acked goes back to its sender at the hand-over; mail acked before does not, unless it was sent to this session alone and is not acked as done. Ack receipt with ack <delivery> only of mail this session will deal with.\n";

  for (const json of [false, true]) {
    it(`prints the message, acks no receipt, and the message goes back at the hand-over${json ? ", with --json" : ""}`, async () => {
      const { lead, worker } = await enrolled();
      const sent = await cli(lead.home, ["send", "--to", worker.position, "--body", "Take the payments bug."]);
      expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);
      const listed = await cli(worker.home, ["inbox", "--json"]);
      const [notice] = JSON.parse(listed.stdout).notices;
      const before = server.seen.length;

      const read = await cli(worker.home, ["read", notice.delivery, "--ack", ...(json ? ["--json"] : [])]);

      expect(read.exit).toBe(EXIT.ok);
      if (json) {
        expect(JSON.parse(read.stdout)).toMatchObject({ body: "Take the payments bug." });
        expect(read.stderr).toBe(`${JSON.stringify({ ackSent: false, reason: "position_draining" })}\n`);
      } else {
        expect(read.stdout).toContain("Take the payments bug.");
        expect(read.stderr).toBe(`\n${NOT_ACKED}`);
      }
      expect(server.seen.slice(before).map((each) => each.path)).toEqual(["/w/acme/v1/fetch"]);

      expect((await cli(worker.home, ["hand-over"])).exit).toBe(EXIT.ok);
      expect((await cli(lead.home, ["fetch-charter"])).exit).toBe(EXIT.ok);
      const returned = await returnsOf(lead);
      expect(returned.map((each) => each.message)).toEqual([notice.message]);
    });
  }

  for (const before of ["receipt", "done"] as const) {
    it(`says it acked nothing, never that a receipt acked before was not, of mail acked ${before === "done" ? "as done" : "for receipt"} before (the second review of PR #351)`, async () => {
      const { lead, worker } = await enrolled();
      expect((await cli(lead.home, ["send", "--to", worker.position, "--body", "Take it."])).exit).toBe(EXIT.ok);
      const [notice] = JSON.parse((await cli(worker.home, ["inbox", "--json"])).stdout).notices;
      expect((await cli(worker.home, ["ack", notice.delivery])).exit).toBe(EXIT.ok);
      if (before === "done") expect((await cli(worker.home, ["ack", notice.delivery, "--done"])).exit).toBe(EXIT.ok);

      const read = await cli(worker.home, ["read", notice.delivery, "--ack"]);
      const readJson = await cli(worker.home, ["read", notice.delivery, "--ack", "--json"]);

      expect([read.exit, read.stderr]).toEqual([EXIT.ok, `\n${NOT_ACKED}`]);
      expect(read.stderr).not.toContain("receipt was not acked");
      expect([readJson.exit, readJson.stderr]).toEqual([
        EXIT.ok,
        `${JSON.stringify({ ackSent: false, reason: "position_draining" })}\n`,
      ]);
      // As the line says, mail acked before does not go back.
      expect((await cli(worker.home, ["hand-over"])).exit).toBe(EXIT.ok);
      expect((await cli(lead.home, ["fetch-charter"])).exit).toBe(EXIT.ok);
      expect(await returnsOf(lead)).toEqual([]);
    });
  }

  for (const json of [false, true]) {
    it(`says by when the drain ends and how long is left, by the server's clock, when the apply gave it a limit${json ? ", with --json" : ""} (#362)`, async () => {
      const endsBy = NOW + 90 * 60_000;
      const { lead, worker } = await enrolled(endsBy);
      expect((await cli(lead.home, ["send", "--to", worker.position, "--body", "Take it."])).exit).toBe(EXIT.ok);
      const [notice] = JSON.parse((await cli(worker.home, ["inbox", "--json"])).stdout).notices;

      const read = await cli(worker.home, ["read", notice.delivery, "--ack", ...(json ? ["--json"] : [])]);

      expect(read.exit).toBe(EXIT.ok);
      expect(read.stderr).toBe(
        json
          ? `${JSON.stringify({ ackSent: false, reason: "position_draining", drainEndsBy: endsBy, drainLeft: 90 * 60_000 })}\n`
          : `\n${NOT_ACKED.replace("being removed,", "being removed by 2026-12-24T10:30:00.000Z, in 90m,").replace(
              "at the hand-over;",
              "at the hand-over, or when that time passes;",
            )}`,
      );
    });
  }

  it("leaves a plain ack after it to ack receipt of mail the session will deal with, which then does not go back", async () => {
    const { lead, worker } = await enrolled();
    expect((await cli(lead.home, ["send", "--to", worker.position, "--body", "Take it."])).exit).toBe(EXIT.ok);
    const [notice] = JSON.parse((await cli(worker.home, ["inbox", "--json"])).stdout).notices;
    expect((await cli(worker.home, ["read", notice.delivery, "--ack"])).exit).toBe(EXIT.ok);

    const acked = await cli(worker.home, ["ack", notice.delivery]);

    expect([acked.exit, acked.stderr]).toEqual([EXIT.ok, ""]);
    expect((await cli(worker.home, ["hand-over"])).exit).toBe(EXIT.ok);
    expect((await cli(lead.home, ["fetch-charter"])).exit).toBe(EXIT.ok);
    expect(await returnsOf(lead)).toEqual([]);
  });
});

describe("a return", () => {
  it("is a line of listen's, which ends --once on it", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const ran = await cli(lead.home, ["listen", "--once", "--wait", "1000"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `returned: ${returned.delivery} ${returned.message} ${returned.cursor}: ${RETURN_SENTENCE}\n`,
      stderr: "",
    });
  });

  it("is an object of its own in listen's JSON", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);

    const ran = await cli(lead.home, ["listen", "--once", "--json", "--wait", "1000"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({ returned });
  });

  it("is listed by inbox in cursor order among the notices, marked returned, and in JSON under returns", async () => {
    const { lead } = await returnedToLead();
    await fromAda(lead);

    const text = await cli(lead.home, ["inbox", "--all"]);
    const json = await cli(lead.home, ["inbox", "--all", "--json"]);

    const listed = JSON.parse(json.stdout);
    const [returned] = listed.returns;
    const [notice] = listed.notices;
    expect(listed.returns).toHaveLength(1);
    expect(listed.notices).toHaveLength(1);
    expect(notice.cursor).toBeGreaterThan(returned.cursor);
    expect(text).toEqual({
      exit: EXIT.ok,
      stdout: `${returned.delivery} ${returned.message} ${returned.cursor} returned\n${notice.delivery} ${notice.message} ${notice.cursor} not-acked\n`,
      stderr: "",
    });
  });

  it("says, where inbox --all stops below the saved cursor, that no inbox lists the mail between", async () => {
    const { lead } = await enrolled();
    const listed = Array.from(
      { length: INBOX_PAGE_MAX * INBOX_RECEIVES_MAX + 1 },
      (_, index) => `returned-${index + 1}`,
    );
    await listReturns(lead.position, listed);
    const next = 10_000 + INBOX_PAGE_MAX * INBOX_RECEIVES_MAX;
    const saved = 10_000 + listed.length;
    const stateFile = join(lead.home, "sessions", "acme", `${lead.position}.json`);
    writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), cursor: saved }));

    const all = await cli(lead.home, ["inbox", "--all"]);

    expect(all.stderr).toBe(
      `politburo: more mail may wait after cursor ${next}: inbox stops after ${INBOX_RECEIVES_MAX} pages. Run inbox without --all to read after the saved cursor, ${saved}: no inbox lists the mail between cursor ${next} and it, which the saved cursor is past; enrol or join again lists the open mail among it from the oldest not yet done.\n`,
    );
  });

  it("fills inbox's pages as returns alone, and inbox says where it stopped and how to read on", async () => {
    const { lead } = await enrolled();
    const listed = Array.from({ length: INBOX_PAGE_MAX * INBOX_RECEIVES_MAX }, (_, index) => `returned-${index + 1}`);
    await listReturns(lead.position, listed);
    const next = 10_000 + listed.length;

    const all = await cli(lead.home, ["inbox", "--all"]);
    const json = await cli(lead.home, ["inbox", "--all", "--json"]);
    const saved = await cli(lead.home, ["inbox"]);

    expect(all.stdout.trimEnd().split("\n")).toHaveLength(listed.length);
    expect(all.stderr).toBe(
      `politburo: more mail may wait after cursor ${next}: inbox stops after ${INBOX_RECEIVES_MAX} pages. Run inbox without --all to read from the saved cursor.\n`,
    );
    expect(JSON.parse(json.stdout)).toMatchObject({ next, more: true });
    expect(saved.stderr).toBe(
      `politburo: more mail may wait after cursor ${next}: inbox stops after ${INBOX_RECEIVES_MAX} pages. Run inbox --advance to keep the cursor past them, then run it again.\n`,
    );
  });

  it("is listed by inbox with no word that no mail waits, when it is all that came", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const listed = await cli(lead.home, ["inbox", "--all"]);

    expect(listed).toEqual({
      exit: EXIT.ok,
      stdout: `${returned.delivery} ${returned.message} ${returned.cursor} returned\n`,
      stderr: "",
    });
  });

  it("is listed by join, which does not say no mail was waiting when only returns came", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const joined = await joinAs(lead);

    expect([joined.exit, joined.stderr]).toEqual([EXIT.ok, ""]);
    expect(joined.stdout).toContain(`returned: ${returned.delivery} ${returned.message} ${returned.cursor}: `);
    expect(joined.stdout).not.toContain("No mail was waiting when this session joined.");
    // No delivery came, so join gives no line about reading deliveries.
    expect(joined.stdout).not.toContain("Read and ack receipt of each of those deliveries");
  });

  it("is printed by fetch-return: who it was to, when and why it came back, then the body", async () => {
    const { lead, worker } = await returnedToLead("Take the payments bug.\n");
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    const at = new Date(NOW).toISOString();
    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: [
        `delivery: ${returned.delivery}`,
        `message: ${returned.message}`,
        "kind: direct",
        `to: position ${worker.position}`,
        `sent: ${at}`,
        `returned: ${at}, hand_over: no session of the recipient's position said it had this message`,
        "",
        "Take the payments bug.\n",
      ].join("\n"),
      stderr: "",
    });
  });

  it("shows the body's hidden characters as escapes, says how many on standard error, and --json gives it exactly", async () => {
    const body = "Take\u202e the\u200b bug\u001b[2J";
    const { lead } = await returnedToLead(body);
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);
    const json = await cli(lead.home, ["fetch-return", returned.delivery, "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout.endsWith("\n\nTake\\u202e the\\u200b bug\\x1b[2J")).toBe(true);
    // The body ends with no newline, so the line starts on one of its own where the two streams are shown together.
    expect(ran.stderr).toBe(
      "\npolitburo: the body holds 3 characters that do not show as sent, printed as escapes; fetch-return --json gives the text exactly.\n",
    );
    expect([json.exit, json.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(json.stdout).body).toBe(body);
  });

  it("says one escaped character in the singular, with no blank line after a body that ends with a newline", async () => {
    const { lead } = await returnedToLead("Take\u00ad it.\n");
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    expect(ran.stdout.endsWith("\n\nTake\\u00ad it.\n")).toBe(true);
    expect(ran.stderr).toBe(
      "politburo: the body holds 1 character that does not show as sent, printed as escapes; fetch-return --json gives the text exactly.\n",
    );
  });

  it("says nothing of escapes when its output could not be written", async () => {
    const { lead } = await returnedToLead("Take\u200b it.");
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const ran = await cli(lead.home, ["fetch-return", returned.delivery], {}, "closed");

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.fault,
      "",
      "politburo: the answer could not be written to standard output (EPIPE). Run the command again to print it.\n",
    ]);
  });

  // A return printed by no fetch-return reached nobody, so the listener keeps it to print again (#523).
  it("is kept for the listener to print again while fetch-return could not print it, and no more once it did", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    const kept = (): unknown => {
      const file = readdirSync(join(lead.home, "sessions"), { recursive: true, encoding: "utf8" }).find((name) =>
        name.endsWith(".shown.json"),
      );
      if (file === undefined) return undefined;
      return z
        .object({ returns: z.array(z.object({ delivery: z.string() })), fetched: z.array(z.string()) })
        .parse(JSON.parse(readFileSync(join(lead.home, "sessions", file), "utf8")));
    };
    const listened = await cli(lead.home, ["listen", "--once", "--wait", "1000"]);
    expect(listened.stdout).toContain(returned.delivery);

    const lost = await cli(lead.home, ["fetch-return", returned.delivery], {}, "closed");
    const whileLost = kept();
    const fetched = await cli(lead.home, ["fetch-return", returned.delivery]);

    expect([lost.exit, fetched.exit]).toEqual([EXIT.fault, EXIT.ok]);
    expect(whileLost).toEqual({ returns: [expect.objectContaining({ delivery: returned.delivery })], fetched: [] });
    expect(kept()).toEqual({ returns: [], fetched: [] });
  });

  it("is printed whole as JSON by fetch-return --json", async () => {
    const { lead, worker } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const ran = await cli(lead.home, ["fetch-return", returned.delivery, "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({
      delivery: returned.delivery,
      message: returned.message,
      recipient: worker.position,
      kind: "direct",
      sentAt: NOW,
      returnedAt: NOW,
      reason: "hand_over",
      body: "Take the payments bug.",
    });
  });

  it("is refused to read, which names fetch-return, and fetch-return refuses a delivery handed to the session", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    await fromAda(lead);
    const listed = JSON.parse((await cli(lead.home, ["inbox", "--all", "--json"])).stdout);

    const read = await cli(lead.home, ["read", returned.delivery]);
    const fetched = await cli(lead.home, ["fetch-return", listed.notices[0].delivery]);

    expect([read.exit, fetched.exit]).toEqual([EXIT.refused, EXIT.refused]);
    expect(read.stderr).toBe(
      "politburo: refused: delivery_unknown\nNo delivery with that id is in this session's mailbox: check the id, which politburo inbox prints first on each line. Read a delivery handed to this session with politburo read, and one returned to it, which politburo inbox marks returned, with politburo fetch-return.\n",
    );
    // The delivery is in the mailbox, so fetch-return says it is no return, not that it is absent.
    expect(fetched.stderr).toBe(
      "politburo: refused: delivery_unknown\nNo message that came back to this session's position has that id: check the id, which politburo inbox prints first on each line, followed by returned for a return. A delivery handed to this session is read with politburo read.\n",
    );
  });

  it("is refused to a person by fetch-return in a person's words when the delivery is no return", async () => {
    await enrolled();
    const ran = await cli(join(root, "ada"), ["fetch-return", "--as-person", "no-such-delivery"], {
      POLITBURO_OWNER_TOKEN: ADA_TOKEN,
    });

    expect(ran).toEqual({
      exit: EXIT.refused,
      stdout: "",
      stderr:
        "politburo: refused: delivery_unknown\nNo message that came back to you has that id: check the id, which politburo inbox --as-person prints first on each line, followed by returned for a return. A delivery handed to you is read with politburo read --as-person.\n",
    });
  });

  it("prints the session a return was sent to, and that it had acked receipt, when the server says so (#360)", async () => {
    const { lead, worker } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    proxy.answerOnce("fetch_return", {
      delivery: returned.delivery,
      message: returned.message,
      recipient: worker.position,
      generation: 4,
      kind: "direct",
      sentAt: NOW,
      returnedAt: NOW,
      reason: "session_replaced",
      taken: true,
      body: "x",
    });

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    const at = new Date(NOW).toISOString();
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(`to: position ${worker.position}, the session of generation 4\n`);
    expect(ran.stdout).toContain(
      `returned: ${at}, session_replaced: the session it was sent to had acked receipt of this message and was not done with it\n`,
    );
  });

  it("prints a return to one session that had not acked receipt as of that session alone (#360)", async () => {
    const { lead, worker } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    proxy.answerOnce("fetch_return", {
      delivery: returned.delivery,
      message: returned.message,
      recipient: worker.position,
      generation: 4,
      kind: "direct",
      sentAt: NOW,
      returnedAt: NOW,
      reason: "session_replaced",
      taken: false,
      body: "x",
    });

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(
      ", session_replaced: the session it was sent to had not acked receipt of this message\n",
    );
  });

  it.each([
    ["replaced", true, "a session of the position acked receipt but processing was not acked"],
    ["hand_over", false, "no session of the position acked receipt"],
  ] as const)("prints the return generation without attributing receipt to it for %s", async (reason, taken, words) => {
    const { lead, worker } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    proxy.answerOnce("fetch_return", {
      delivery: returned.delivery,
      message: returned.message,
      recipient: worker.position,
      generation: 4,
      kind: "direct",
      sentAt: NOW,
      returnedAt: NOW,
      reason,
      taken,
      body: "x",
    });

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(`to: position ${worker.position}, returned from generation 4\n`);
    expect(ran.stdout).toContain(`returned: ${new Date(NOW).toISOString()}, ${reason}: ${words}\n`);
  });

  it("prints a return to the session of generation 1, the first a position has (#360)", async () => {
    const { lead, worker } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    proxy.answerOnce("fetch_return", {
      delivery: returned.delivery,
      message: returned.message,
      recipient: worker.position,
      generation: 1,
      kind: "direct",
      sentAt: NOW,
      returnedAt: NOW,
      reason: "session_replaced",
      taken: true,
      body: "x",
    });

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(`to: position ${worker.position}, the session of generation 1\n`);
  });

  // A generation no session holds, and either key of a session's return
  // without the other, would print a line that is untrue of the message.
  for (const [name, part] of [
    ["names a generation no session holds", { generation: 0, taken: true }],
    ["names a session's generation with no word of its receipt", { generation: 4 }],
    ["says a session had acked receipt without naming the session", { taken: true }],
    ["says a session had not acked receipt without naming the session", { taken: false }],
  ] as const) {
    it(`refuses an answer that ${name}, as one this command does not read (#360)`, async () => {
      const { lead, worker } = await returnedToLead();
      const [returned] = await returnsOf(lead);
      if (returned === undefined) throw new Error("Nothing came back");
      proxy.answerOnce("fetch_return", {
        delivery: returned.delivery,
        message: returned.message,
        recipient: worker.position,
        kind: "direct",
        sentAt: NOW,
        returnedAt: NOW,
        reason: "session_replaced",
        body: "x",
        ...part,
      });

      const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

      expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
        EXIT.fault,
        "",
        "politburo: the server failed: the server's answer is not one this command reads. Running the command again is safe.\n",
      ]);
    });
  }

  it("sends that it reads mail to one session, which today's server passes over (#360)", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    const before = server.seen.length;

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(server.seen.slice(before).map((each) => each.headers[SESSIONS_HEADER])).toEqual([SESSIONS_READS]);
  });

  it("prints a time past what a date holds as its milliseconds", async () => {
    const { lead, worker } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");
    const far = 9_000_000_000_000_000;
    proxy.answerOnce("fetch_return", {
      delivery: returned.delivery,
      message: returned.message,
      recipient: worker.position,
      kind: "direct",
      sentAt: NOW,
      returnedAt: far,
      reason: "hand_over",
      body: "x",
    });

    const ran = await cli(lead.home, ["fetch-return", returned.delivery]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(
      `returned: ${far} milliseconds after the epoch, hand_over: no session of the recipient's position said it had this message\n`,
    );
  });

  it("is printed by inbox with the server's controls escaped, in its lines and in its JSON", async () => {
    const { lead } = await returnedToLead();
    const delivery = "\u009b2Jreturn-1";
    const message = "\u001b[31mmessage-1\u007f";
    const received = { notices: [], returns: [{ delivery, message, cursor: 900 }], next: 900 };

    proxy.answerOnce("receive", received);
    const lines = await cli(lead.home, ["inbox", "--all"]);
    proxy.answerOnce("receive", received);
    const json = await cli(lead.home, ["inbox", "--all", "--json"]);

    expect([lines.exit, json.exit]).toEqual([EXIT.ok, EXIT.ok]);
    expect(lines.stdout.split("\n")[0]).toBe("\\u009b2Jreturn-1 \\x1b[31mmessage-1\\x7f 900 returned");
    expect(json.stdout.split("\n")[0]).toContain(
      '"delivery":"\\u009b2Jreturn-1","message":"\\u001b[31mmessage-1\\u007f"',
    );
    for (const out of [lines.stdout, json.stdout]) expect(out).not.toMatch(/[^\P{Cc}\n]/u);
    // The escapes are JSON's own, so the value read back is the server's.
    expect(JSON.parse(json.stdout.split("\n")[0] ?? "").returns[0]).toEqual({ delivery, message, cursor: 900 });
  });

  it("is said by enrol to be past the listener once the cursor kept reaches it, and not before", () => {
    const returned = { delivery: "return-1", message: "message-1", cursor: 7 };
    const mail = { notices: [], next: 7, more: false, returns: [returned], moreReturns: false };
    const said = (cursorKept: number): string => waitingLines(mail, cursorKept)[0] ?? "";

    expect(said(6)).toContain("the listener may print it too: read each once");
    expect(said(7)).toContain("the listener will not print it as new mail, though it prints again");
    expect(said(8)).toContain("the listener will not print it as new mail, though it prints again");
  });

  it("is listed by enrol past report-in's first page, every one before the cursor kept", {
    timeout: 120_000,
  }, async () => {
    const count = INBOX_PAGE_MAX + 1;
    const { lead } = await returnedPastAPage(count);
    // A delivery after every return, so report-in's next is past them all.
    await fromAda(lead);
    const returns = await returnsOf(lead);
    expect(returns).toHaveLength(count);

    const enrolled_ = await enrol(lead);
    const listed = await cli(lead.home, ["inbox", "--json"]);

    expect([enrolled_.exit, enrolled_.stderr]).toEqual([EXIT.ok, ""]);
    expect(enrolled_.stdout).toContain(`${count} messages this session's position sent have come back; `);
    // Why each came back is fetch-return's to say, since mail to one session may come back once acked (#360).
    expect(enrolled_.stdout).toContain(
      "Read each with fetch-return, which says why it came back; a return needs no ack, and enrol and join list every return again",
    );
    expect(enrolled_.stdout).not.toContain("said it had");
    expect(enrolled_.stdout).not.toContain("and more after them");
    for (const returned of returns) {
      expect(enrolled_.stdout).toContain(`returned: ${returned.delivery} ${returned.message} ${returned.cursor}: `);
    }
    // The cursor kept is past every return, so a receive from it gives none of them again.
    expect(JSON.parse(listed.stdout).returns).toEqual([]);
  });

  // Item 1 of #259's leftovers: enrol read the returns past report-in's first
  // page by receiving, which handed over again a delivery acked as done.
  it("past report-in's first page are read by enrol without handing over mail acked as done", {
    timeout: 120_000,
  }, async () => {
    const { lead } = await returnedPastAPage(INBOX_PAGE_MAX + 1);
    await fromAda(lead);
    const [notice] = JSON.parse((await cli(lead.home, ["inbox", "--json"])).stdout).notices;
    for (const step of [["read"], ["ack"], ["ack", "--done"]]) {
      const ran = await cli(lead.home, [...step, notice.delivery]);
      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    }
    const handovers = async (): Promise<number> =>
      (await server.world("acme").log()).filter(
        (event) => event.type === "DeliveryHandedOver" && event.stream.id === notice.delivery,
      ).length;
    const before = await handovers();
    const from = server.seen.length;

    const ran = await enrol(lead);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(`${INBOX_PAGE_MAX + 1} messages this session's position sent have come back; `);
    expect(await handovers()).toBe(before);
    // Since #417 a receive records no handover of mail acked as done either, so
    // the routes called are what show enrol read the returns without receiving.
    expect(server.seen.slice(from).map((each) => each.path)).not.toContain("/w/acme/v1/receive");
    expect(server.seen.slice(from).map((each) => each.path)).toContain("/w/acme/v1/list_returns");
  });

  it("past report-in's first page are read by enrol once the new session's state is kept, and when the read fails a report-in again is named", {
    timeout: 120_000,
  }, async () => {
    const { lead } = await returnedPastAPage(INBOX_PAGE_MAX + 1);
    await fromAda(lead);
    const stateFile = join(lead.home, "sessions", "acme", `${lead.position}.json`);
    const generationOf = (): unknown => JSON.parse(readFileSync(stateFile, "utf8")).generation;
    const claimFile = join(lead.home, "sessions", "acme", `${lead.position}.binding-claim.json`);
    const earlier = generationOf();
    let kept: unknown;
    let claimed: unknown;
    proxy.beforeOnce("list_returns", () => {
      kept = generationOf();
      claimed = JSON.parse(readFileSync(claimFile, "utf8")).generation;
    });
    proxy.refuseOnce("list_returns", "receive_cursor_invalid");

    const ran = await enrol(lead);

    expect(ran.exit).toBe(EXIT.ok);
    // The state and the binding claim the first list of returns found are the new session's, kept before it.
    expect(kept).not.toBe(earlier);
    expect(kept).toBe(generationOf());
    expect(claimed).toBe(kept);
    expect(ran.stdout).toContain(
      `${INBOX_PAGE_MAX} messages this session's position sent have come back, and more after them, which could not be read now: inbox --all lists them`,
    );
  });

  it("past report-in's first page are read by join once where it joined, the state and the binding claim are kept", {
    timeout: 120_000,
  }, async () => {
    const { lead } = await returnedPastAPage(INBOX_PAGE_MAX + 1);
    await fromAda(lead);
    const folder = join(lead.home, "sessions", "acme");
    const earlier = JSON.parse(readFileSync(join(folder, `${lead.position}.json`), "utf8")).generation;
    let found: unknown;
    proxy.beforeOnce("list_returns", () => {
      found = {
        joined: JSON.parse(readFileSync(join(lead.home, "joined.json"), "utf8")).workspace,
        state: JSON.parse(readFileSync(join(folder, `${lead.position}.json`), "utf8")).generation,
        charter: JSON.parse(readFileSync(join(folder, `${lead.position}.charter.json`), "utf8")).generation,
        claim: JSON.parse(readFileSync(join(folder, `${lead.position}.binding-claim.json`), "utf8")).generation,
      };
    });

    const joined = await joinAs(lead);

    expect([joined.exit, joined.stderr]).toEqual([EXIT.ok, ""]);
    const generation = JSON.parse(readFileSync(join(folder, `${lead.position}.json`), "utf8")).generation;
    expect(generation).not.toBe(earlier);
    expect(found).toEqual({ joined: "acme", state: generation, charter: generation, claim: generation });
  });

  it("is listed by enrol, and a receive from report-in's next gives it again when it is newer than every delivery", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);
    if (returned === undefined) throw new Error("Nothing came back");

    const enrolled = await enrol(lead);
    const listened = await cli(lead.home, ["listen", "--once", "--wait", "1000"]);

    expect(enrolled.exit).toBe(EXIT.ok);
    expect(enrolled.stdout).toContain("1 message this session's position sent has come back");
    expect(enrolled.stdout).not.toContain("No mail is waiting.");
    expect(enrolled.stdout).toContain("the listener may print it too: read each once");
    expect(enrolled.stdout).toContain(`returned: ${returned.delivery} ${returned.message} ${returned.cursor}: `);
    expect(listened.stdout).toBe(
      `returned: ${returned.delivery} ${returned.message} ${returned.cursor}: ${RETURN_SENTENCE}\n`,
    );
  });

  it("is listed by enrol's JSON under the mail, with whether more follow", async () => {
    const { lead } = await returnedToLead();
    const [returned] = await returnsOf(lead);

    const ran = await enrol(lead, ["--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout).mail).toMatchObject({ returns: [returned], moreReturns: false });
  });
});

describe("returns past a page", () => {
  it("past report-in's next are left by enrol to the listener, which a receive from the cursor kept gives", async () => {
    const { lead } = await enrolled();
    const listed = Array.from({ length: INBOX_PAGE_MAX + 1 }, (_, index) => `returned-${index + 1}`);
    // Every return is past the mailbox's last delivery, so past report-in's next.
    await listReturns(lead.position, listed);

    const ran = await enrol(lead);
    const inbox = await cli(lead.home, ["inbox", "--json"]);

    const lines = ran.stdout.split("\n").filter((line) => line.startsWith("returned: "));
    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).not.toContain("and more after them");
    expect(lines.map((line) => line.split(" ")[1])).toEqual(listed.slice(0, INBOX_PAGE_MAX));
    expect(JSON.parse(inbox.stdout).returns.map((each: Return) => each.delivery)).toEqual(listed);
  });

  it("past report-in's next and before the cursor kept are listed by enrol for the same session given back, and none after it", async () => {
    const { lead, code } = await givenBackPastTheCursor();

    const ran = await enrolWith(lead, code);
    const listened = await cli(lead.home, ["listen", "--once", "--wait", "1000"]);

    const delivered = (text: string): readonly string[] =>
      text
        .split("\n")
        .filter((line) => line.startsWith("returned: "))
        .map((line) => line.split(" ")[1] ?? "");
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toContain(`${KEPT_PAST} messages this session's position sent have come back; `);
    expect(ran.stdout).toContain("the listener will not print them");
    expect(ran.stdout).not.toContain("and more after them");
    // Every return up to the cursor kept, the one at it too, and none the listener gives after it.
    expect(delivered(ran.stdout)).toEqual(PAST_NEXT.slice(0, KEPT_PAST));
    expect(delivered(listened.stdout)).toEqual(PAST_NEXT.slice(KEPT_PAST));
  });

  it("past report-in's first page are read by enrol, from a server with no list of returns, only until a receive leaves the cursor where it was", async () => {
    const { lead, code } = await givenBackPastTheCursor();
    proxy.unknownOnce("list_returns");
    proxy.answerOnce("receive", { notices: [], returns: [], next: 10_000 + INBOX_PAGE_MAX });
    const before = proxy.calls("receive");

    const ran = await enrolWith(lead, code);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(proxy.calls("receive") - before).toBe(1);
    expect(ran.stdout).toContain(`${INBOX_PAGE_MAX} messages this session's position sent have come back; `);
  });

  it("past report-in's first page are read by enrol from a server with no list of returns by receiving, every one before the cursor kept", async () => {
    const { lead, code } = await givenBackPastTheCursor();
    proxy.unknownOnce("list_returns");
    const before = proxy.calls("receive");

    const ran = await enrolWith(lead, code);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(proxy.calls("receive") - before).toBeGreaterThan(0);
    expect(ran.stdout).toContain(`${KEPT_PAST} messages this session's position sent have come back; `);
    expect(ran.stdout).not.toContain("and more after them");
  });

  it("past report-in's first page are read by enrol with a list of returns alone, and no receive", async () => {
    const { lead, code } = await givenBackPastTheCursor();
    const before = { receive: proxy.calls("receive"), listed: proxy.calls("list_returns") };

    const ran = await enrolWith(lead, code);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(proxy.calls("receive") - before.receive).toBe(0);
    expect(proxy.calls("list_returns") - before.listed).toBe(2);
  });

  it("past report-in's first page are read by enrol only while a list of returns moves its cursor, and the rest are left to a report-in again", async () => {
    const { lead, code } = await givenBackPastTheCursor();
    proxy.answerOnce("list_returns", { returns: [], next: 0, more: true });
    const before = proxy.calls("list_returns");

    const ran = await enrolWith(lead, code);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(proxy.calls("list_returns") - before).toBe(1);
    expect(ran.stdout).toContain("and more after them");
  });

  // Item 2 of #259's leftovers: the read counts against the claim's lifetime, so a long one printed a claim lapsed.
  it.each([
    ["this run's own, which is kept again from the time the read ended", false],
    ["another's, kept since, which is left as it is", true],
  ])(
    "past report-in's first page are read by enrol, and the binding claim, where it is %s",
    async (_name, replaced) => {
      const { lead, code } = await givenBackPastTheCursor();
      const claimFile = join(lead.home, "sessions", "acme", `${lead.position}.binding-claim.json`);
      const early = NOW - 4 * 60_000;
      let during: Record<string, unknown> = {};
      proxy.beforeOnce("list_returns", () => {
        const read = JSON.parse(readFileSync(claimFile, "utf8"));
        during = { ...read, keptAt: early, ...(replaced ? { claim: "f".repeat(32) } : {}) };
        writeFileSync(claimFile, JSON.stringify(during));
      });

      const ran = await enrolWith(lead, code);

      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      const after = JSON.parse(readFileSync(claimFile, "utf8"));
      expect(after).toEqual(replaced ? during : { ...during, keptAt: NOW });
    },
  );

  it("past report-in's first page are read by enrol once the state is kept, and a stop met there is kept and ends it", async () => {
    const { lead, code } = await givenBackPastTheCursor();
    proxy.stopOnce("list_returns", "session_replaced");

    const ran = await enrolWith(lead, code);

    expect(ran.exit).toBe(EXIT.stop);
    const stop = JSON.parse(readFileSync(join(lead.home, "sessions", "acme", `${lead.position}.stop.json`), "utf8"));
    expect(stop).toMatchObject({ code: "session_replaced", position: lead.position });
    // The claim's line was never printed, so nothing could bind with it.
    expect(existsSync(join(lead.home, "sessions", "acme", `${lead.position}.binding-claim.json`))).toBe(false);
  });

  it("past report-in's first page are read by enrol before a session link it could not send is told, so a stop met there is told alone", async () => {
    const unread = { POLITBURO_SESSION_LINK: "none" };
    const told = (ran: Ran) =>
      ran.stderr.split("\n").filter((line) => line.includes("POLITBURO_SESSION_LINK") || line.includes("session_link"));
    const { lead, code } = await givenBackPastTheCursor();
    proxy.stopOnce("list_returns", "session_replaced");

    const stopped = await enrolWith(lead, code, [], unread);
    const readJson = await enrolWith(lead, code, ["--json"], unread);

    expect(stopped.exit).toBe(EXIT.stop);
    // The stop's own line is all it writes.
    expect(stopped.stderr).toBe(
      "politburo: this session must stop (session_replaced): A later session has reported in for this position, so this one must stop working as it.\n",
    );
    // The same report-in with no stop in the read tells it, in a line and as a warning.
    expect(readJson.exit).toBe(EXIT.ok);
    expect(told(readJson)).toEqual([JSON.stringify({ warning: { code: "session_link_not_sent" } })]);
    expect(told(await enrolWith(lead, code, [], unread))).toHaveLength(1);
  });
});

// Two pages of returns and more past report-in's own first page, so enrol lists them over two pages.
const KEPT_PAST = 2 * INBOX_PAGE_MAX + 50;
const PAST_NEXT = Array.from({ length: KEPT_PAST + 2 }, (_, index) => `returned-${index + 1}`);

/**
 * The lead enrolled, with more returns than a page past report-in's `next`,
 * which its listener has passed, and two more after the cursor it kept: a
 * report-in again with the same code gives the same session back, with a
 * cursor kept past report-in's `next`.
 */
async function givenBackPastTheCursor(): Promise<{ readonly lead: Enrolled; readonly code: string }> {
  const { lead } = await enrolled();
  const code = await codeFor(lead);
  const first = await enrolWith(lead, code);
  expect([first.exit, first.stderr]).toEqual([EXIT.ok, ""]);
  await listReturns(lead.position, PAST_NEXT.slice(0, KEPT_PAST));
  for (let heard = 0; heard < 3; heard += 1) {
    expect((await cli(lead.home, ["listen", "--once", "--wait", "1000"])).exit).toBe(EXIT.ok);
    // What each run printed is forgotten, so the next receives the page after it instead of
    // printing those returns again as mail no session dealt with (#523): this walks the cursor.
    rmSync(join(lead.home, "sessions", "acme", `${lead.position}.shown.json`), { force: true });
  }
  await listReturns(lead.position, PAST_NEXT.slice(KEPT_PAST), 10_000 + KEPT_PAST);
  return { lead, code };
}

/**
 * Lists returns in a position's mailbox, as the inbox's projector would for
 * mail it sent that came back, each a row of its own, with cursors past any
 * the log gives here.
 */
async function listReturns(position: string, deliveries: readonly string[], after = 10_000): Promise<void> {
  await server.world("acme").core((_core, host) =>
    host.storage.transaction(async (tx) => {
      for (const [index, delivery] of deliveries.entries()) {
        await tx.exec(
          "INSERT INTO inbox_returns (sequence, delivery_id, mailbox, message_id, recipient, sender, kind, reason, returned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            after + index + 1,
            delivery,
            JSON.stringify(["position", position]),
            `message-of-${delivery}`,
            "returned-by",
            JSON.stringify({ kind: "position", position, generation: 1 }),
            "direct",
            "hand_over",
            NOW,
          ],
        );
      }
    }),
  );
}

describe("a return to a person", () => {
  it("is printed by fetch-return --as-person", async () => {
    const { worker } = await enrolled();
    const ada = join(root, "ada");
    const asAda = (argv: readonly string[]): Promise<Ran> => cli(ada, argv, { POLITBURO_OWNER_TOKEN: ADA_TOKEN });
    expect((await asAda(["send", "--as-person", "--to", worker.position, "--body", "From Ada."])).exit).toBe(EXIT.ok);
    expect((await cli(worker.home, ["hand-over"])).exit).toBe(EXIT.ok);
    const listed = JSON.parse((await asAda(["inbox", "--as-person", "--json"])).stdout);
    const [returned] = listed.returns;

    const ran = await asAda(["fetch-return", "--as-person", returned.delivery, "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toMatchObject({
      delivery: returned.delivery,
      recipient: worker.position,
      reason: "hand_over",
      body: "From Ada.",
    });
  });

  it("names fetch-return --as-person --json in the line that says how many characters were escaped", async () => {
    const { worker } = await enrolled();
    const ada = join(root, "ada");
    const asAda = (argv: readonly string[]): Promise<Ran> => cli(ada, argv, { POLITBURO_OWNER_TOKEN: ADA_TOKEN });
    const body = "From\u200b Ada.\n";
    expect((await asAda(["send", "--as-person", "--to", worker.position, "--body", body])).exit).toBe(EXIT.ok);
    expect((await cli(worker.home, ["hand-over"])).exit).toBe(EXIT.ok);
    const listed = JSON.parse((await asAda(["inbox", "--as-person", "--json"])).stdout);
    const [returned] = listed.returns;

    const ran = await asAda(["fetch-return", "--as-person", returned.delivery]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout.endsWith("\n\nFrom\\u200b Ada.\n")).toBe(true);
    expect(ran.stderr).toBe(
      "politburo: the body holds 1 character that does not show as sent, printed as escapes; fetch-return --as-person --json gives the text exactly.\n",
    );
  });
});

// Every call goes through a proxy in front of the loopback server, since a
// session keeps the server it reported in at. Made released, the proxy stands
// for a server from before returns: it drops the header a client reads
// returns by, which such a server never reads, and answers its own unknown
// route for fetch_return and list_returns, which it does not have.
type Proxy = {
  readonly url: string;
  release(): void;
  /** Answers the next call to the route with this result instead of the server's. */
  answerOnce(route: string, result: unknown): void;
  /** Refuses the next call to the route with this code instead of the server's answer. */
  refuseOnce(route: string, code: string): void;
  /** Answers the next call to the route as a server without it does, with route_unknown. */
  unknownOnce(route: string): void;
  /** Refuses the next call to the route with this code as a stop. */
  stopOnce(route: string, code: string): void;
  /** Runs the step when the next call to the route arrives, before anything answers it. */
  beforeOnce(route: string, step: () => void): void;
  /** How many calls to the route have arrived. */
  calls(route: string): number;
  readonly close: () => Promise<void>;
};

async function proxyTo(behind: LoopbackServer): Promise<Proxy> {
  const base = new URL(behind.url);
  let released = false;
  const answers = new Map<string, { readonly status: number; readonly body: unknown }>();
  const steps = new Map<string, () => void>();
  const counts = new Map<string, number>();
  const proxied = http.createServer((request, response) => {
    const route = request.url?.split("/v1/").at(-1) ?? "";
    counts.set(route, (counts.get(route) ?? 0) + 1);
    const step = steps.get(route);
    if (step !== undefined) {
      steps.delete(route);
      step();
    }
    const answer = answers.get(route);
    if (answer !== undefined) {
      answers.delete(route);
      request.resume();
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
      return;
    }
    if (
      released &&
      (request.url?.endsWith("/v1/fetch_return") === true || request.url?.endsWith("/v1/list_returns") === true)
    ) {
      request.resume();
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "route_unknown" } }));
      return;
    }
    const headers = { ...request.headers };
    if (released) delete headers[RETURNS_HEADER];
    const forwarded = http.request(
      { host: base.hostname, port: base.port, method: request.method, path: request.url, headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    request.pipe(forwarded);
  });
  await new Promise<void>((listening) => proxied.listen(0, "127.0.0.1", listening));
  const address = proxied.address();
  if (address === null || typeof address === "string") throw new Error("The proxy has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    release: () => {
      released = true;
    },
    answerOnce: (route, result) => {
      answers.set(route, { status: 200, body: { result } });
    },
    refuseOnce: (route, code) => {
      answers.set(route, { status: 400, body: { error: { code } } });
    },
    unknownOnce: (route) => {
      answers.set(route, { status: 404, body: { error: { code: "route_unknown" } } });
    },
    stopOnce: (route, code) => {
      answers.set(route, { status: 409, body: { error: { code, stop: true } } });
    },
    beforeOnce: (route, step) => {
      steps.set(route, step);
    },
    calls: (route) => counts.get(route) ?? 0,
    close: () =>
      new Promise((closed) => {
        proxied.closeAllConnections();
        proxied.close(() => closed());
      }),
  };
}

describe("a server from before returns", () => {
  it("leaves listen, inbox and enrol as they were: no return is printed, and nothing fails", async () => {
    const { lead } = await returnedToLead();
    await fromAda(lead);
    const from = server.seen.length;
    proxy.release();

    const inbox = await cli(lead.home, ["inbox", "--all", "--json"]);
    const text = await cli(lead.home, ["inbox", "--all"]);
    const listened = await cli(lead.home, ["listen", "--once", "--wait", "1000"]);
    const enrolled = await enrol(lead);

    const listed = JSON.parse(inbox.stdout);
    const [notice] = listed.notices;
    // The not-acked marks are #523's, which this fake server, being of today otherwise, still gives.
    expect([inbox.exit, Object.keys(listed)]).toEqual([EXIT.ok, ["notices", "next", "more", "unacked"]]);
    expect(listed.notices).toHaveLength(1);
    expect(text.stdout).toBe(`${notice.delivery} ${notice.message} ${notice.cursor} not-acked\n`);
    expect(listened).toEqual({
      exit: EXIT.ok,
      stdout: `${notice.delivery} ${notice.message} ${notice.cursor}\n`,
      stderr: "",
    });
    expect(enrolled.exit).toBe(EXIT.ok);
    expect(enrolled.stdout).toContain("1 delivery is waiting.");
    expect(enrolled.stdout).not.toContain("come back");
    expect(server.seen.slice(from).every((seen) => seen.headers[RETURNS_HEADER] === undefined)).toBe(true);
  });

  it("is said plainly to have no returns when fetch-return asks one", async () => {
    const { lead } = await enrolled();
    proxy.release();

    const ran = await cli(lead.home, ["fetch-return", "some-delivery"]);

    expect(ran).toEqual({
      exit: EXIT.refused,
      stdout: "",
      stderr: `politburo: refused: route_unknown\n${FETCH_RETURN_ROUTE_UNKNOWN}\n`,
    });
    expect(FETCH_RETURN_ROUTE_UNKNOWN).toContain("POLITBURO_URL or --url does not name a Politburo server");
  });
});
