import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appliedTopologyAnswer,
  CONTACT_GRANULARITY,
  issuedEnrolmentCodeAnswer,
  PRESENCE_WINDOW,
} from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { EXIT } from "./exit-code/exit-code.ts";
import type { Io } from "./io/io.ts";
import { thisMachine } from "./machine/machine.ts";
import { POSITIONS_PAGES_MAX } from "./positions/positions.ts";
import { REFUSAL_SENTENCES } from "./refusal/refusal.ts";
import { run } from "./run/run.ts";
import { age } from "./time-text/time-text.ts";

// The commands a session's hooks and its owner use around its work:
// `heartbeat`, `charter`, `status` and `positions`, a session's and with
// `--as-person` a person's, run in-process
// against the core over real HTTP on the loopback, with the fake host behind
// it. The server's clock and the CLI's are one value the tests move, so
// presence and ages are exact.

/** Ada's owner token: as long as a deployed host requires, 32 bytes or more. */
const ADA_TOKEN = "ada-owner-token-for-tests-only-5e1b7c3d9f";
const BEA_TOKEN = "bea-owner-token-for-tests-only-8a4f2e6c1d";
const ADA = { person: "ada-owner-token-for-tests-only-5e1b7c3d9f" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

/** 17 Dec 2026, 09:00 UTC, in milliseconds since the epoch. */
const START = Date.UTC(2026, 11, 17, 9, 0, 0);
const MINUTE = 60_000;

// Every byte the commands wrote, every secret they were given or kept, and
// ids that are printed, for the search at the end.
const written: string[] = [];
const secrets = new Set<string>([ADA_TOKEN, BEA_TOKEN]);
const printedIds = new Set<string>();

let server: LoopbackServer;
let root: string;
let now: number;
let interceptions: ((seen: SeenRequest, count: number) => Interception | undefined)[];

beforeEach(async () => {
  interceptions = [];
  now = START;
  server = await loopbackServer({
    intercept: (seen, count) => interceptions.map((intercept) => intercept(seen, count)).find(Boolean),
    now: () => now,
  });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  server.world("acme").host.identity.signIn(BEA_TOKEN, "bea");
  root = mkdtempSync(join(tmpdir(), "politburo-kit-"));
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

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string; readonly calls: number };

type Given = {
  readonly onSleep?: () => void;
  readonly env?: Readonly<Record<string, string>>;
  /** Standard output closes before the first text written with `print`. */
  readonly outputClosed?: true;
  /** How the CLI was run, which the commands it names follow; plain `politburo` when absent. */
  readonly cli?: string;
};

/** Runs the CLI in-process with the state folder, arguments and environment given, and counts the calls it made. */
async function cli(home: string, argv: readonly string[], given: Given = {}): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const before = server.seen.length;
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: home,
      POLITBURO_TOPOLOGY: "build",
      ...given.env,
    },
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new Uint8Array()),
    stdout: (text) => {
      stdout += text;
      written.push(text);
    },
    print: (text) => {
      if (given.outputClosed === true) return Promise.resolve({ unwritten: "ENOSPC" });
      io.stdout(text);
      return Promise.resolve("written");
    },
    stderr: (text) => {
      stderr += text;
      written.push(text);
    },
    home: join(root, "user-home"),
    cwd: join(root, "user-home"),
    sleep: async () => {
      given.onSleep?.();
    },
    now: () => now,
    interrupt: new AbortController().signal,
    cli: given.cli ?? "politburo",
    machine: thisMachine(),
    startDetached: () => {
      throw new Error("Only a hook starts a process of its own");
    },
    newCommandId: () => nextId("command"),
  };
  const exit = await run(io, "0.0.0-test");
  return { exit, stdout, stderr, calls: server.seen.length - before };
}

/** Runs the CLI as Ada, a person, with her owner token. */
const asAda = (argv: readonly string[]): Promise<Ran> =>
  cli(join(root, "ada"), argv, { env: { POLITBURO_OWNER_TOKEN: ADA_TOKEN } });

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

/** A session enrolled by `politburo enrol` into a state folder of its own. */
type Session = {
  readonly position: string;
  readonly home: string;
  readonly file: string;
  readonly charterFile: string;
  /** What enrol printed. */
  readonly enrolled: string;
  readonly as: (argv: readonly string[], given?: Given) => Promise<Ran>;
};

/** A workspace with the team applied by Ada, and a way to enrol a session for each of its positions. */
async function workspace() {
  const world = server.world("acme");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: nextId("apply"), topology: "build", baseVersion: 0, document: TEAM },
        { ...ADA, now },
      ),
    ),
  );
  const positionOf = (key: string): string => {
    const found = applied.positions.find((position) => position.key === key);
    if (found === undefined) throw new Error(`No position ${key}`);
    printedIds.add(found.id);
    return found.id;
  };
  const issue = async (key: string): Promise<string> => {
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: nextId("issue"), topology: "build", position: positionOf(key) },
          { ...ADA, now },
        ),
      ),
    );
    secrets.add(issued.code);
    return issued.code;
  };
  const enrol = async (key: string, home: string = join(root, key.replace("payments/", ""))): Promise<Session> => {
    const position = positionOf(key);
    const code = await issue(key);
    const enrolled = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code } });
    expect([enrolled.exit, enrolled.stderr]).toEqual([EXIT.ok, ""]);
    const file = join(home, "sessions", "acme", `${position}.json`);
    noteTokens(file);
    return {
      position,
      home,
      file,
      charterFile: join(home, "sessions", "acme", `${position}.charter.json`),
      enrolled: enrolled.stdout,
      as: (argv, given) => cli(home, argv, given),
    };
  };
  return { world, positionOf, issue, enrol };
}

/** Notes the tokens a state file holds for the search. */
function noteTokens(file: string): void {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof value !== "object" || value === null) throw new Error("State is not an object");
  if ("sessionToken" in value && typeof value.sessionToken === "string") secrets.add(value.sessionToken);
  if ("mailboxToken" in value && typeof value.mailboxToken === "object" && value.mailboxToken !== null) {
    if ("text" in value.mailboxToken && typeof value.mailboxToken.text === "string") {
      secrets.add(value.mailboxToken.text);
    }
  }
}

function jsonOf(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof value !== "object" || value === null) throw new Error("Not an object");
  return Object.fromEntries(Object.entries(value));
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("heartbeat", () => {
  it("sends one heartbeat with the session token and an empty body, and prints nothing", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const token = jsonOf(lead.file).sessionToken;
    now += 5 * MINUTE;
    const before = server.seen.length;

    const ran = await lead.as(["heartbeat"]);

    expect(ran).toEqual({ exit: EXIT.ok, stdout: "", stderr: "", calls: 1 });
    const [sent] = callsTo("heartbeat", before);
    expect(sent?.headers.authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(sent?.body ?? "")).toEqual({});
    // The server heard from the session at the heartbeat's time.
    const [listed] = JSON.parse((await asAda(["positions", "--as-person", "--json"])).stdout).positions;
    expect(listed).toMatchObject({ id: lead.position, generation: 1, lastHeardAt: START + 5 * MINUTE, present: true });
  });

  it("ends with the stop code and one line when a later session holds the position", async () => {
    const { enrol } = await workspace();
    const first = await enrol("payments/lead");
    await enrol("payments/lead", join(root, "later"));

    const ran = await first.as(["heartbeat"]);
    const json = await first.as(["heartbeat", "--json"]);

    expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.stop, "", 1]);
    expect(ran.stderr).toBe(
      `politburo: this session must stop (session_replaced): ${REFUSAL_SENTENCES.session_replaced}\n`,
    );
    expect([json.exit, json.stderr]).toEqual([EXIT.stop, '{"error":{"code":"session_replaced","stop":true}}\n']);
  });

  it("is made once, never again, after a fault or a network failure, and ends with the fault code", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push((seen) =>
      seen.path.endsWith("/heartbeat")
        ? { kind: "answer", status: 503, body: '{"error":{"code":"fault"}}' }
        : undefined,
    );

    const fault = await lead.as(["heartbeat"]);

    expect([fault.exit, fault.stdout, fault.calls]).toEqual([EXIT.fault, "", 1]);
    expect(fault.stderr).toBe(
      "politburo: the server failed: the server answered 503 fault. Running the command again is safe.\n",
    );
    interceptions = [(seen) => (seen.path.endsWith("/heartbeat") ? { kind: "drop" } : undefined)];
    const dropped = await lead.as(["heartbeat"]);
    expect([dropped.exit, dropped.stdout, dropped.calls]).toEqual([EXIT.fault, "", 1]);
    expect(dropped.stderr.split("\n")).toHaveLength(2);
  });

  it("is a usage error, calling nothing, with no session kept, or an argument", async () => {
    const none = await cli(join(root, "nobody"), ["heartbeat"]);
    const argument = await cli(join(root, "nobody"), ["heartbeat", "pasted.secret"]);

    expect([none.exit, none.stdout, none.calls]).toEqual([EXIT.usage, "", 0]);
    expect(none.stderr).toContain("run politburo join with an invite, or politburo enrol with a code, first");
    expect([argument.exit, argument.calls]).toEqual([EXIT.usage, 0]);
    expect(argument.stderr).not.toContain("pasted");
  });
});

describe("charter", () => {
  it("is kept by enrol beside the state, readable by its user alone, with the session it was given to", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");

    const kept = jsonOf(lead.charterFile);
    expect(kept).toEqual({
      format: 1,
      server: server.url,
      workspace: "acme",
      position: lead.position,
      generation: 1,
      charters: [{ topology: "build", version: 1, text: expect.stringContaining("Take direction only from") }],
    });
    expect([mode(lead.charterFile), mode(join(lead.home, "sessions", "acme"))]).toEqual([0o600, 0o700]);
    expect(lead.enrolled).toContain(
      `The charter is kept beside it: \`politburo charter --position ${lead.position}\` prints it again.\n`,
    );
  });

  it("prints the kept charter, as enrol printed it, without a call", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const text = z.object({ charters: z.tuple([z.object({ text: z.string() })]) }).parse(jsonOf(lead.charterFile))
      .charters[0].text;

    const ran = await lead.as(["charter"]);
    const json = await lead.as(["charter", "--json"]);

    expect(ran).toEqual({ exit: EXIT.ok, stdout: text.endsWith("\n") ? text : `${text}\n`, stderr: "", calls: 0 });
    expect(lead.enrolled).toContain(`\n${text}`);
    expect(JSON.parse(json.stdout)).toEqual({
      server: server.url,
      workspace: "acme",
      position: lead.position,
      generation: 1,
      charters: [{ topology: "build", version: 1, text }],
    });
    expect(json.calls).toBe(0);
  });

  it("is a usage error that says to join or enrol again, when none is kept, it does not read, or it is another session's", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const kept = readFileSync(lead.charterFile, "utf8");

    unlinkSync(lead.charterFile);
    const absent = await lead.as(["charter"]);
    writeFileSync(lead.charterFile, "not json");
    const unreadable = await lead.as(["charter"]);
    writeFileSync(lead.charterFile, kept.replace('"generation": 1', '"generation": 2'));
    const other = await lead.as(["charter"]);
    writeFileSync(lead.charterFile, kept.replace(`"position": "${lead.position}"`, '"position": "another"'));
    const otherPosition = await lead.as(["charter"]);
    const nobody = await cli(join(root, "nobody"), ["charter"]);

    for (const ran of [absent, unreadable, other, otherPosition, nobody]) {
      expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.usage, "", 0]);
    }
    expect(absent.stderr).toContain("No charter is kept for this session");
    expect(unreadable.stderr).toContain("cannot be read");
    expect(other.stderr).toContain("another session of this position");
    expect(otherPosition.stderr).toContain("another session of this position");
    // In a home that holds several positions, the command as printed must name this one to run.
    for (const ran of [absent, unreadable, other, otherPosition]) {
      expect(ran.stderr).toContain(`fetch-charter --position ${lead.position}\``);
      // The state keeps no record of how the session reported in, so the fallback names both ways.
      expect(ran.stderr).toContain(
        "join - <<'INVITE'` (the invite on the line after it, and `INVITE` on the next) again with the invite this session joined with, or `POLITBURO_ENROLMENT_CODE=<the code> politburo enrol` again with the code it enrolled with, whichever way it reported in,",
      );
    }
    expect(nobody.stderr).toBe(
      "politburo: No session has reported in here in workspace acme: run politburo join with an invite, or politburo enrol with a code, first.\n",
    );
    // The state alone is still a session: its other commands run.
    expect((await lead.as(["status"])).exit).toBe(EXIT.ok);
  });

  it("is kept again by enrol run again with the same code, under the same generation", async () => {
    const { issue, positionOf } = await workspace();
    const home = join(root, "lead");
    const code = await issue("payments/lead");
    expect((await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code } })).exit).toBe(EXIT.ok);
    const file = join(home, "sessions", "acme", `${positionOf("payments/lead")}.charter.json`);
    noteTokens(join(home, "sessions", "acme", `${positionOf("payments/lead")}.json`));
    unlinkSync(file);

    const again = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code } });

    expect(again.exit).toBe(EXIT.ok);
    expect(jsonOf(file)).toMatchObject({ generation: 1 });
    expect((await cli(home, ["charter"])).exit).toBe(EXIT.ok);
  });

  it("leaves the listener's cursor where it was when enrol runs again for the same session", async () => {
    const { world, issue, positionOf } = await workspace();
    const home = join(root, "lead");
    const lead = positionOf("payments/lead");
    const code = await issue("payments/lead");
    expect((await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code } })).exit).toBe(EXIT.ok);
    const file = join(home, "sessions", "acme", `${lead}.json`);
    noteTokens(file);
    const before = jsonOf(file).cursor;
    const send = await world.post(
      "send",
      {
        commandId: nextId("send"),
        topology: "build",
        to: { kind: "position", position: lead },
        kind: "direct",
        body: "Cut the release.",
      },
      { ...ADA, now },
    );
    expect(send.status).toBe(200);

    const again = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: code } });

    expect(again.exit).toBe(EXIT.ok);
    expect(again.stdout).toContain("1 delivery is waiting.");
    noteTokens(file);
    expect(jsonOf(file)).toMatchObject({ generation: 1, cursor: before });
    // A new session starts from report-in's cursor, past the mail it was told of.
    const later = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: await issue("payments/lead") } });
    expect(later.exit).toBe(EXIT.ok);
    noteTokens(file);
    expect(jsonOf(file).generation).toBe(2);
    expect(jsonOf(file).cursor).not.toBe(before);
  });

  it("keeps nothing when the charters cannot be kept, and says so with the fault code", async () => {
    const { issue } = await workspace();
    const home = join(root, "sessions-blocked");
    mkdirSync(home);
    writeFileSync(join(home, "sessions"), "a file where the sessions folder should be");

    const ran = await cli(home, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: await issue("payments/lead") } });

    expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.fault, "", 1]);
    expect(ran.stderr).toContain("its state could not be kept");
  });

  it("sends nothing when the report-in's command id cannot be kept, and says so with the fault code", async () => {
    const { issue } = await workspace();
    const blocked = join(root, "blocked");
    writeFileSync(blocked, "a file where the state folder should be");

    const ran = await cli(blocked, ["enrol"], { env: { POLITBURO_ENROLMENT_CODE: await issue("payments/lead") } });

    expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.fault, "", 0]);
    expect(ran.stderr).toContain("the report-in's command id could not be kept");
    expect(ran.stderr).toContain("so nothing was sent");
  });
});

describe("fetch-charter", () => {
  it("asks the server for the session's charter, keeps it beside the state and prints it as charter does", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const kept = readFileSync(lead.charterFile, "utf8");
    unlinkSync(lead.charterFile);
    const from = server.seen.length;

    const ran = await lead.as(["fetch-charter"]);

    const printed = await lead.as(["charter"]);
    expect([ran.exit, ran.stderr, ran.calls]).toEqual([EXIT.ok, "", 1]);
    expect(callsTo("fetch_charter", from)).toHaveLength(1);
    expect(jsonOf(lead.charterFile)).toEqual({ ...JSON.parse(kept), handoverSequence: expect.any(Number) });
    expect([mode(lead.charterFile), mode(join(lead.home, "sessions", "acme"))]).toEqual([0o600, 0o700]);
    expect(ran.stdout).toBe(printed.stdout);
    const handedOver = (await server.world("acme").log()).filter((event) => event.type === "CharterHandedOver");
    expect(handedOver.map((event) => [event.stream.id, event.payload])).toEqual([
      [lead.position, { generation: 1, charterVersion: 1 }],
    ]);
  });

  it("leaves a charter due it was asked for until it has printed it, and none once it has", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const due = join(lead.home, "sessions", "acme", `${lead.position}.charter-due.json`);
    writeFileSync(due, "{}\n");

    const ran = await lead.as(["fetch-charter"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(existsSync(due)).toBe(false);
  });

  it("leaves the charter due when its output could not be written, and names why (#239)", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const due = join(lead.home, "sessions", "acme", `${lead.position}.charter-due.json`);
    writeFileSync(due, "{}\n");

    const ran = await lead.as(["fetch-charter"], { outputClosed: true });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
    expect(ran.stderr).toBe(
      "politburo: the charter was fetched but could not be written to standard output (ENOSPC). Run fetch-charter again.\n",
    );
    expect(existsSync(due)).toBe(true);

    const json = await lead.as(["fetch-charter", "--json"], { outputClosed: true });

    expect([json.exit, json.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(json.stderr)).toEqual({ error: { code: "output_closed", reason: "ENOSPC" } });
    expect(existsSync(due)).toBe(true);
  });

  it("prints the session, the version and the charters with --json", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");

    const ran = await lead.as(["fetch-charter", "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({
      server: server.url,
      workspace: "acme",
      position: lead.position,
      generation: 1,
      version: 1,
      charters: [{ topology: "build", version: 1, text: expect.stringContaining("Take direction only from") }],
    });
  });

  it("sends a new command id on each run, so a second run is handed the charter again", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const from = server.seen.length;

    await lead.as(["fetch-charter"]);
    await lead.as(["fetch-charter"]);

    const sent = callsTo("fetch_charter", from).map((seen) => JSON.parse(seen.body).commandId);
    expect(new Set(sent).size).toBe(2);
    const places = (await server.world("acme").log())
      .filter((event) => event.type === "CharterHandedOver")
      .map((event) => event.sequence);
    expect(places).toHaveLength(2);
    expect(jsonOf(lead.charterFile)).toMatchObject({ handoverSequence: places[1] });
    const handedOver = (await server.world("acme").log()).filter((event) => event.type === "CharterHandedOver");
    expect(handedOver).toHaveLength(2);
  });

  it("tells an earlier session to stop with exit 3, keeps the stop and leaves the kept charter as it was", async () => {
    const { enrol } = await workspace();
    const first = await enrol("payments/lead");
    await enrol("payments/lead", join(root, "lead-2"));
    const kept = readFileSync(first.charterFile, "utf8");

    const ran = await first.as(["fetch-charter"]);

    expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.stop, "", 1]);
    expect(ran.stderr).toContain("session_replaced");
    expect(readFileSync(first.charterFile, "utf8")).toBe(kept);
    expect(existsSync(join(first.home, "sessions", "acme", `${first.position}.stop.json`))).toBe(true);
  });

  it.each([
    ["a later generation", { generation: 2 }],
    ["another server", { server: "https://politburo.example.org" }],
  ])(
    "keeps nothing when an enrol for %s replaced the session's state while the call ran, and says so",
    async (_name, change) => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const kept = readFileSync(lead.charterFile, "utf8");
      let replaced = false;
      interceptions.push((seen) => {
        if (!seen.path.endsWith("/fetch_charter") || replaced) return undefined;
        replaced = true;
        // As a later enrol in the same home would leave it, while the server answers.
        const state = JSON.parse(readFileSync(lead.file, "utf8"));
        writeFileSync(lead.file, JSON.stringify({ ...state, ...change }));
        return undefined;
      });

      const ran = await lead.as(["fetch-charter"]);

      expect(replaced).toBe(true);
      // A command run once is told to run again as the session now kept, which in a shared home is most often the
      // agent's own later report-in: only listen, whose tokens are the replaced session's, stops here (#250).
      expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
      expect(ran.stderr).toBe(
        "politburo: the charter was fetched, but this session's state was replaced while the call ran, so it was not kept: run the command again as the session now kept.\n",
      );
      expect(readFileSync(lead.charterFile, "utf8")).toBe(kept);
      // The state is another session's, so no stop of this one is kept beside it.
      expect(existsSync(join(lead.home, "sessions", "acme", `${lead.position}.stop.json`))).toBe(false);
    },
  );

  it("prints the charter, and says it could not be kept, with the fault code, when its file cannot be written", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const printed = await lead.as(["charter"]);
    unlinkSync(lead.charterFile);
    mkdirSync(join(lead.charterFile, "in-the-way"), { recursive: true });

    const ran = await lead.as(["fetch-charter"]);

    expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.fault, printed.stdout, 1]);
    expect(ran.stderr).toContain("the charter was fetched, but it could not be kept in");
  });

  // Changes a file while the server answers the fetch, as another command in the same home could.
  function whileFetching(change: () => void): { readonly changed: () => boolean } {
    let changed = false;
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/fetch_charter") || changed) return undefined;
      changed = true;
      change();
      return undefined;
    });
    return { changed: () => changed };
  }

  it("loads an unplaced charter and replaces it with a placed fetch of the same version", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const legacy = JSON.parse(readFileSync(lead.charterFile, "utf8"));
    expect(legacy).not.toHaveProperty("handoverSequence");
    expect((await lead.as(["charter"])).exit).toBe(EXIT.ok);
    expect((await lead.as(["fetch-charter"])).exit).toBe(EXIT.ok);
    const place = (await server.world("acme").log()).find((event) => event.type === "CharterHandedOver")?.sequence;
    expect(place).toBeDefined();
    expect(JSON.parse(readFileSync(lead.charterFile, "utf8"))).toEqual({ ...legacy, handoverSequence: place });
  });

  it("prints and keeps the later handover when an earlier answer arrives second at the same version", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const before = JSON.parse(readFileSync(lead.charterFile, "utf8"));
    const later = JSON.stringify({
      ...before,
      handoverSequence: 500,
      charters: [{ topology: "build", version: 1, text: "Admins may direct you." }],
    });
    whileFetching(() => writeFileSync(lead.charterFile, later));
    const ran = await lead.as(["fetch-charter"]);
    expect([ran.exit, ran.stdout]).toEqual([EXIT.ok, "Admins may direct you.\n"]);
    expect(readFileSync(lead.charterFile, "utf8")).toBe(later);
  });

  it("tells enrol and fetch to wait for another charter writer when its claim stays held", async () => {
    const { issue, positionOf } = await workspace();
    const home = join(root, "held");
    const env = { POLITBURO_ENROLMENT_CODE: await issue("payments/lead") };
    expect((await cli(home, ["enrol"], { env })).exit).toBe(EXIT.ok);
    const file = join(home, "sessions", "acme", `${positionOf("payments/lead")}.charter.json`);
    const before = readFileSync(file, "utf8");
    writeFileSync(`${file}.claim`, "1\n");
    for (const name of ["fetch-charter", "enrol"]) {
      const ran = await cli(home, [name], {
        env,
        onSleep: () => {
          now += 3000;
        },
      });
      expect(ran.exit).toBe(EXIT.fault);
      expect(ran.stderr).toContain("Another command holds the charter file");
      expect(ran.stderr).not.toContain("Make the folder writable");
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  });

  it("keeps a placed charter across an unplaced retry of the same report-in", async () => {
    const { issue, positionOf } = await workspace();
    const home = join(root, "retry");
    const env = { POLITBURO_ENROLMENT_CODE: await issue("payments/lead") };
    const file = join(home, "sessions", "acme", `${positionOf("payments/lead")}.charter.json`);
    expect((await cli(home, ["enrol"], { env })).exit).toBe(EXIT.ok);
    expect((await cli(home, ["fetch-charter"])).exit).toBe(EXIT.ok);
    const placed = readFileSync(file, "utf8").replace(
      "Take direction only from",
      "Different charter. Take direction only from",
    );
    expect(JSON.parse(placed)).toHaveProperty("handoverSequence");
    writeFileSync(file, placed);
    const retry = await cli(home, ["enrol"], { env });
    expect(retry.exit).toBe(EXIT.ok);
    expect(retry.stdout).toContain("The charter kept on disk may differ");
    expect(retry.stdout).toContain("fetch-charter");
    expect(retry.stdout).not.toContain("prints it again");
    expect(readFileSync(file, "utf8")).toBe(placed);
    const fresh = { POLITBURO_ENROLMENT_CODE: await issue("payments/lead") };
    expect((await cli(home, ["enrol"], { env: fresh })).exit).toBe(EXIT.ok);
    expect(jsonOf(file)).toMatchObject({ generation: 2 });
    expect(jsonOf(file)).not.toHaveProperty("handoverSequence");
  });

  it("leaves a later version kept by another run while the call ran, and prints that one", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const kept = JSON.parse(readFileSync(lead.charterFile, "utf8"));
    const later = JSON.stringify({
      ...kept,
      charters: [{ topology: "build", version: 2, text: "The later charter." }],
    });
    const change = whileFetching(() => writeFileSync(lead.charterFile, later));

    const ran = await lead.as(["fetch-charter"]);

    expect(change.changed()).toBe(true);
    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([EXIT.ok, "The later charter.\n", ""]);
    expect(readFileSync(lead.charterFile, "utf8")).toBe(later);
  });

  it("leaves a later session's charter kept beside this session's state, and stops, keeping the stop for the hooks", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    // Enrol writes the charter first: between its two writes the state still names generation 1.
    const later = readFileSync(lead.charterFile, "utf8").replace('"generation": 1', '"generation": 2');
    const change = whileFetching(() => writeFileSync(lead.charterFile, later));

    const ran = await lead.as(["fetch-charter"]);

    expect(change.changed()).toBe(true);
    // A later session holds the position, as a later report-in that could not write its state leaves it (#251, #250).
    expect([ran.exit, ran.stdout]).toEqual([EXIT.stop, ""]);
    expect(ran.stderr).toContain(
      `a later session's charter is kept beside this session's state, so a later session holds position ${lead.position} and the charter was not kept: stop working as position ${lead.position}: send and ack nothing more as it, and do not arm its listener.`,
    );
    expect(readFileSync(lead.charterFile, "utf8")).toBe(later);
    // The state is still this session's, so the stop is kept beside it for the hooks to tell.
    expect((await lead.as(["status"])).exit).toBe(EXIT.stop);
  });

  it.each([
    ["a later generation", { generation: 7 }],
    ["the same generation and a later version", { charters: [{ topology: "build", version: 2, text: "Elsewhere." }] }],
  ])(
    "replaces a charter kept for another server with %s, as enrol counts generations within one server",
    async (_, other) => {
      const { enrol } = await workspace();
      const lead = await enrol("payments/lead");
      const kept = JSON.parse(readFileSync(lead.charterFile, "utf8"));
      const elsewhere = JSON.stringify({ ...kept, server: "https://elsewhere.example", ...other });
      const change = whileFetching(() => writeFileSync(lead.charterFile, elsewhere));

      const ran = await lead.as(["fetch-charter"]);

      expect(change.changed()).toBe(true);
      expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
      expect(JSON.parse(readFileSync(lead.charterFile, "utf8"))).toEqual({
        ...kept,
        handoverSequence: expect.any(Number),
      });
    },
  );

  it.each([
    ["another position's", "a later generation", { position: "another-position", generation: 7 }],
    [
      "another position's",
      "the same generation and a later version",
      { position: "another-position", charters: [{ topology: "build", version: 2, text: "Theirs." }] },
    ],
    ["another workspace's", "a later generation", { workspace: "elsewhere", generation: 7 }],
    [
      "another workspace's",
      "the same generation and a later version",
      { workspace: "elsewhere", charters: [{ topology: "build", version: 2, text: "Theirs." }] },
    ],
  ])("replaces %s charter, copied in, with %s", async (_, __, other) => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const kept = JSON.parse(readFileSync(lead.charterFile, "utf8"));
    const copied = JSON.stringify({ ...kept, ...other });
    const change = whileFetching(() => writeFileSync(lead.charterFile, copied));

    const ran = await lead.as(["fetch-charter"]);

    expect(change.changed()).toBe(true);
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(readFileSync(lead.charterFile, "utf8"))).toEqual({
      ...kept,
      handoverSequence: expect.any(Number),
    });
  });

  it("replaces an earlier generation's charter, kept at a later version, with the one fetched", async () => {
    const { enrol } = await workspace();
    await enrol("payments/lead");
    const lead = await enrol("payments/lead");
    const kept = JSON.parse(readFileSync(lead.charterFile, "utf8"));
    expect(kept.generation).toBe(2);
    const earlier = JSON.stringify({
      ...kept,
      generation: 1,
      charters: [{ topology: "build", version: 2, text: "The earlier session's." }],
    });
    const change = whileFetching(() => writeFileSync(lead.charterFile, earlier));

    const ran = await lead.as(["fetch-charter"]);

    expect(change.changed()).toBe(true);
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).not.toContain("The earlier session's.");
    expect(JSON.parse(readFileSync(lead.charterFile, "utf8"))).toEqual({
      ...kept,
      handoverSequence: expect.any(Number),
    });
  });

  it("prints the charter and says the state can no longer be read, not that it was replaced, when it went while the call ran", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const kept = readFileSync(lead.charterFile, "utf8");
    const change = whileFetching(() => unlinkSync(lead.file));

    const ran = await lead.as(["fetch-charter", "--json"]);

    expect(change.changed()).toBe(true);
    expect(ran.exit).toBe(EXIT.fault);
    // The handover is recorded, so what was fetched is printed all the same.
    expect(JSON.parse(ran.stdout)).toMatchObject({ position: lead.position, generation: 1, version: 1 });
    expect(JSON.parse(ran.stderr)).toEqual({ error: { code: "state_not_kept", reason: "state_absent" } });
    expect(readFileSync(lead.charterFile, "utf8")).toBe(kept);
  });

  it("says to report in again either way, as it cannot tell which, when the state went while the call ran", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const printed = (await lead.as(["charter"])).stdout;
    const change = whileFetching(() => unlinkSync(lead.file));

    const ran = await lead.as(["fetch-charter"], { cli: "npx -y @politburo/cli@1.2.3" });

    expect(change.changed()).toBe(true);
    expect(ran.exit).toBe(EXIT.fault);
    // What is printed above is the charter's text, as a run with its state in place prints it.
    expect(ran.stdout).toBe(printed);
    // The commands it names are in the form the CLI was run in (#373).
    expect(ran.stderr).toBe(
      "politburo: the charter was fetched, but this session's state can no longer be read (state_absent), so it was not kept: to keep it, run npx -y @politburo/cli@1.2.3 join again with the invite this session joined with, or npx -y @politburo/cli@1.2.3 enrol again with the code it enrolled with, whichever way it reported in.\n",
    );
  });

  it.each([
    ["does not read", (state: string) => state.slice(0, 10)],
    [
      "names another position",
      (state: string) => JSON.stringify({ ...JSON.parse(state), position: "another-position" }),
    ],
    ["names another workspace", (state: string) => JSON.stringify({ ...JSON.parse(state), workspace: "elsewhere" })],
  ])("prints the charter and says the state can no longer be read when it %s after the call", async (_, change) => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const kept = readFileSync(lead.charterFile, "utf8");
    const printed = (await lead.as(["charter"])).stdout;
    const state = readFileSync(lead.file, "utf8");
    const changed = whileFetching(() => writeFileSync(lead.file, change(state)));

    const ran = await lead.as(["fetch-charter"]);

    expect(changed.changed()).toBe(true);
    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, printed]);
    expect(ran.stderr).toContain("this session's state can no longer be read (state_unreadable), so it was not kept");
    expect(readFileSync(lead.charterFile, "utf8")).toBe(kept);
  });

  it("prints a later version another run kept, not the one fetched, when the state went while the call ran", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const kept = JSON.parse(readFileSync(lead.charterFile, "utf8"));
    const later = JSON.stringify({
      ...kept,
      charters: [{ topology: "build", version: 2, text: "The later charter." }],
    });
    const change = whileFetching(() => {
      writeFileSync(lead.charterFile, later);
      unlinkSync(lead.file);
    });

    const ran = await lead.as(["fetch-charter"]);

    expect(change.changed()).toBe(true);
    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, "The later charter.\n"]);
    // Said of the charter printed, which is the later one kept, not the one fetched.
    expect(ran.stderr).toBe(
      "politburo: a later charter of this session, already kept, stands in place of the one fetched, and this session's state can no longer be read (state_absent): to keep the session, run politburo join again with the invite this session joined with, or politburo enrol again with the code it enrolled with, whichever way it reported in.\n",
    );
    expect(readFileSync(lead.charterFile, "utf8")).toBe(later);
  });

  it("prints nothing and says a later session holds the position when the state went after an enrol kept a later session's charter", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const later = readFileSync(lead.charterFile, "utf8").replace('"generation": 1', '"generation": 2');
    const change = whileFetching(() => {
      writeFileSync(lead.charterFile, later);
      unlinkSync(lead.file);
    });

    const ran = await lead.as(["fetch-charter"]);

    expect(change.changed()).toBe(true);
    // Told to stop working as the position, it ends as a stop does (#250).
    expect([ran.exit, ran.stdout]).toEqual([EXIT.stop, ""]);
    // A later session holds the position: reporting in again with this session's credential would bring it back.
    expect(ran.stderr).toBe(
      `politburo: the charter was fetched, but a later session's charter is kept and this session's state can no longer be read (state_absent), so a later session holds position ${lead.position} and the charter was not kept: stop working as position ${lead.position}: send and ack nothing more as it, and do not arm its listener. To take it again while the topology still holds it, ask an owner of the topology for a fresh invite or a new enrolment code; once it is retired, ask them which position to staff instead.\n`,
    );
    expect(ran.stderr).not.toContain("again with the");
    expect(readFileSync(lead.charterFile, "utf8")).toBe(later);
  });

  it.each([
    ["a later session's charter is kept beside this session's state", "charter_later"],
    ["a later session's charter is kept and the state is gone", "state_absent"],
  ] as const)("says with --json why the session was replaced when %s, and that it must stop", async (_name, reason) => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const later = readFileSync(lead.charterFile, "utf8").replace('"generation": 1', '"generation": 2');
    const change = whileFetching(() => {
      writeFileSync(lead.charterFile, later);
      if (reason === "state_absent") unlinkSync(lead.file);
    });

    const ran = await lead.as(["fetch-charter", "--json"]);

    expect(change.changed()).toBe(true);
    expect([ran.exit, ran.stdout]).toEqual([EXIT.stop, ""]);
    expect(JSON.parse(ran.stderr)).toEqual({ error: { code: "state_replaced", reason, stop: true } });
  });

  it("says with --json that the state now holds another session, with no stop, when it does", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const state = readFileSync(lead.file, "utf8");
    const change = whileFetching(() => {
      writeFileSync(lead.file, JSON.stringify({ ...JSON.parse(state), generation: 2 }));
    });

    const ran = await lead.as(["fetch-charter", "--json"]);

    expect(change.changed()).toBe(true);
    expect([ran.exit, ran.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(ran.stderr)).toEqual({ error: { code: "state_replaced", reason: "state_other_session" } });
  });

  it("is a usage error, with no call, for a home with no session", async () => {
    await workspace();

    const ran = await cli(join(root, "nobody"), ["fetch-charter"]);

    expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.usage, "", 0]);
  });
});

describe("status", () => {
  it("says which position's session is kept, with exit 0 and no call", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");

    const ran = await lead.as(["status"]);
    const json = await lead.as(["status", "--json"]);

    expect([ran.exit, ran.stderr, ran.calls]).toEqual([EXIT.ok, "", 0]);
    const [first, second, ...rest] = ran.stdout.split("\n");
    expect(first).toBe(
      `Reported in as position ${lead.position} (payments/lead): role lead in team payments of topology build, generation 1, at ${server.url} in workspace acme.`,
    );
    // Enrolled from a terminal, the claim waits for a hook that does not run here; join's tests pin each line.
    expect(second).toMatch(/^It is not bound to a session yet: a binding claim waits for the kit's tool-use hook, /);
    expect(second).toContain(`\`politburo join --again --position ${lead.position}\``);
    expect(rest).toEqual([""]);
    expect([json.exit, json.calls]).toEqual([EXIT.ok, 0]);
    expect(JSON.parse(json.stdout)).toEqual({
      kept: true,
      server: server.url,
      workspace: "acme",
      topology: "build",
      position: lead.position,
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      binding: "claimed",
    });
  });

  it("ends with 1 when no session is kept for the server and workspace, another server's included", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const other = "https://politburo.example.org";

    const none = await cli(join(root, "nobody"), ["status"]);
    const otherWorkspace = await lead.as(["status", "--workspace", "elsewhere"]);
    const otherServer = await lead.as(["status", "--url", other]);
    const json = await cli(join(root, "nobody"), ["status", "--json"]);
    const npx = await cli(join(root, "nobody"), ["status"], { cli: "npx -y @politburo/cli@1.2.3" });

    expect([none.exit, none.stderr, none.calls]).toEqual([EXIT.refused, "", 0]);
    // The commands it names are in the form the CLI was run in (#373).
    expect(npx.stdout).toBe(
      `No session is kept here for workspace acme at ${server.url}: run npx -y @politburo/cli@1.2.3 join with an invite, or npx -y @politburo/cli@1.2.3 enrol with a code, first.\n`,
    );
    expect(none.stdout).toBe(
      `No session is kept here for workspace acme at ${server.url}: run politburo join with an invite, or politburo enrol with a code, first.\n`,
    );
    expect([otherWorkspace.exit, otherWorkspace.stdout]).toEqual([
      EXIT.refused,
      `No session is kept here for workspace elsewhere at ${server.url}: run politburo join with an invite, or politburo enrol with a code, first.\n`,
    ]);
    expect([otherServer.exit, otherServer.stdout, otherServer.calls]).toEqual([
      EXIT.refused,
      `No session is kept here for workspace acme at ${other}: position ${lead.position} reported in at ${server.url}.\n`,
      0,
    ]);
    expect([json.exit, JSON.parse(json.stdout)]).toEqual([
      EXIT.refused,
      { kept: false, server: server.url, workspace: "acme" },
    ]);
  });

  it("is a usage error with no server, with several positions and none named, or with state that does not read", async () => {
    const { enrol } = await workspace();
    const home = join(root, "both");
    const lead = await enrol("payments/lead", home);
    const worker = await enrol("payments/worker", home);

    const noServer = await cli(home, ["status"], { env: { POLITBURO_URL: "" } });
    const several = await cli(home, ["status"]);
    const named = await cli(home, ["status", "--position", worker.position]);
    const fromEnvironment = await cli(home, ["status"], { env: { POLITBURO_POSITION: lead.position } });
    writeFileSync(lead.file, "not json");
    const unreadable = await cli(home, ["status", "--position", lead.position]);

    expect([noServer.exit, noServer.stdout]).toEqual([EXIT.usage, ""]);
    expect(noServer.stderr).toContain("No server");
    expect([several.exit, several.stdout]).toEqual([EXIT.usage, ""]);
    expect(several.stderr).toContain("the CLI cannot tell which is this session's");
    // Sessions that share one environment cannot each set a variable (#163), but each can name its position on a
    // command, which is what the line says to do (#290).
    expect(several.stderr).not.toContain("POLITBURO_POSITION");
    expect(several.stderr).toContain("Name this session's own with --position on each command");
    expect(named.exit).toBe(EXIT.ok);
    expect(named.stdout).toContain(`position ${worker.position} (payments/worker)`);
    expect(fromEnvironment.stdout).toContain(`position ${lead.position} (payments/lead)`);
    expect([unreadable.exit, unreadable.stdout]).toEqual([EXIT.usage, ""]);
    expect(unreadable.stderr).toContain("cannot be read");
    expect(server.seen.filter((seen) => !/report_in|apply_topology|issue_enrolment_code/.test(seen.path))).toEqual([]);
  });

  it("tells a stop kept for the session first, with exit 3 and no advice to join again", async () => {
    const { enrol } = await workspace();
    const first = await enrol("payments/lead");
    await enrol("payments/lead", join(root, "lead-2"));
    // A session command told the stop keeps it beside the state, as the heartbeat does.
    expect((await first.as(["fetch-charter"])).exit).toBe(EXIT.stop);
    const calls = server.seen.length;

    const ran = await first.as(["status"]);
    const json = await first.as(["status", "--json"]);

    expect([ran.exit, ran.stderr, json.exit, server.seen.length]).toEqual([EXIT.stop, "", EXIT.stop, calls]);
    expect(ran.stdout).toBe(
      [
        `Politburo: this session was replaced (session_replaced): a later session holds position payments/lead (id ${first.position}).`,
        `Stop working as position payments/lead (id ${first.position}): send and ack nothing more as it, and do not arm its listener. To take the position again while the topology still holds it, ask an owner of the topology for a fresh invite or a new enrolment code; once it is retired, ask them which position to staff instead.`,
        `Reported in as position ${first.position} (payments/lead): role lead in team payments of topology build, generation 1, at ${server.url} in workspace acme.`,
        "",
      ].join("\n"),
    );
    expect(ran.stdout).not.toContain("join");
    expect(JSON.parse(json.stdout)).toEqual({
      kept: true,
      server: server.url,
      workspace: "acme",
      topology: "build",
      position: first.position,
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      binding: "claimed",
      stop: { code: "session_replaced" },
    });
  });

  it("tells a stop for its own position alone in a home of several, and none kept for another session", async () => {
    const { enrol } = await workspace();
    const home = join(root, "both");
    const lead = await enrol("payments/lead", home);
    const worker = await enrol("payments/worker", home);
    await enrol("payments/lead", join(root, "lead-2"));
    expect((await cli(home, ["fetch-charter", "--position", lead.position])).exit).toBe(EXIT.stop);

    const stopped = await cli(home, ["status", "--position", lead.position]);
    const other = await cli(home, ["status", "--position", worker.position, "--json"]);
    // A stop left behind by an earlier session of the position, as when its removal failed when the home enrolled again,
    // is another session's, so it is none for the one kept now. Generation 1 reads as one, as a 0 would not.
    const firstGeneration = Number(jsonOf(worker.file).generation);
    await enrol("payments/worker", home);
    const workerStop = join(home, "sessions", "acme", `${worker.position}.stop.json`);
    const leadStop = jsonOf(join(home, "sessions", "acme", `${lead.position}.stop.json`));
    writeFileSync(workerStop, JSON.stringify({ ...leadStop, position: worker.position, generation: firstGeneration }));
    const earlier = await cli(home, ["status", "--position", worker.position]);

    expect(stopped.exit).toBe(EXIT.stop);
    expect(stopped.stdout).toContain("this session was replaced (session_replaced)");
    expect(other.exit).toBe(EXIT.ok);
    expect(JSON.parse(other.stdout)).not.toHaveProperty("stop");
    expect(Number(jsonOf(worker.file).generation)).toBe(firstGeneration + 1);
    expect(earlier.exit).toBe(EXIT.ok);
    expect(earlier.stdout).toMatch(/^Reported in as position /);
  });

  it("shows the control characters in what it prints from the state", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    writeFileSync(lead.file, JSON.stringify({ ...jsonOf(lead.file), role: "lead\u001b[2J\u009b" }));

    const ran = await lead.as(["status"]);
    const json = await lead.as(["status", "--json"]);

    expect(ran.stdout).toContain("role lead\\x1b[2J\\u009b in team");
    expect(json.stdout).toContain('"role":"lead\\u001b[2J\\u009b"');
    writeFileSync(lead.file, JSON.stringify({ ...jsonOf(lead.file), server: "https://a\u001b[2J.example.org" }));
    const otherServer = await lead.as(["status"]);
    expect([otherServer.exit, otherServer.stdout]).toEqual([
      EXIT.refused,
      `No session is kept here for workspace acme at ${server.url}: position ${lead.position} reported in at https://a\\x1b[2J.example.org.\n`,
    ]);
  });
});

describe("positions --as-person", () => {
  it("lists each position with its binding, presence, when it was last heard from and its mail", async () => {
    const { enrol, positionOf } = await workspace();
    const lead = await enrol("payments/lead");
    now += 90_000;
    const before = server.seen.length;

    const ran = await asAda(["positions", "--as-person"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      [
        `payments/lead  team payments  role lead  id ${lead.position}  generation 1  present  last heard 90s ago at 2026-12-17T09:00:00.000Z  no deliveries sent in the last day  no unread mail  never asked for mail  not listening`,
        `payments/worker  team payments  role worker  id ${positionOf("payments/worker")}  unbound  not present  never heard from  no deliveries sent in the last day  no unread mail  never asked for mail  not listening`,
        "",
      ].join("\n"),
    );
    const [call] = callsTo("list_positions", before);
    expect(call?.headers.authorization).toBe(`Owner ${ADA_TOKEN}`);
    expect(JSON.parse(call?.body ?? "")).toEqual({ topology: "build", after: 0 });
  });

  it("shows last the link a session gave when it reported in and since, which no person's call carries (#309)", async () => {
    const { enrol, issue, positionOf } = await workspace();
    await enrol("payments/lead");
    const link = "https://example.test/code/session_worker";
    const code = await issue("payments/worker");
    const home = join(root, "linked-worker");
    const before = server.seen.length;
    const enrolled = await cli(home, ["enrol"], {
      env: { POLITBURO_ENROLMENT_CODE: code, POLITBURO_SESSION_LINK: link },
    });
    expect([enrolled.exit, enrolled.stderr]).toEqual([EXIT.ok, ""]);
    noteTokens(join(home, "sessions", "acme", `${positionOf("payments/worker")}.json`));
    const [reported] = callsTo("report_in", before);
    expect(reported?.headers["politburo-session-link"]).toBe(link);
    expect(Object.keys(JSON.parse(reported?.body ?? "")).sort()).toEqual(["code", "commandId"]);

    const listedFrom = server.seen.length;
    const ran = await asAda(["positions", "--as-person"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const [leadLine, workerLine] = ran.stdout.split("\n");
    expect(leadLine).not.toContain("link");
    expect(
      workerLine?.startsWith(
        `payments/worker  team payments  role worker  id ${positionOf("payments/worker")}  generation 1  present`,
      ),
    ).toBe(true);
    expect(workerLine?.endsWith(`  not listening  link ${link}`)).toBe(true);
    expect(callsTo("list_positions", listedFrom)[0]?.headers["politburo-session-link"]).toBe(undefined);
  });

  it("tells enrol's caller of a POLITBURO_SESSION_LINK that does not check, in a line or as a warning, and sends no link (#309)", async () => {
    const { issue } = await workspace();
    const line =
      "politburo: POLITBURO_SESSION_LINK is not an address the server takes (politburo --help gives the rule), so the report-in carried none. If none was meant, nothing need change.";
    for (const json of [false, true]) {
      const before = server.seen.length;
      const enrolled = await cli(join(root, `unread-link-${json}`), json ? ["enrol", "--json"] : ["enrol"], {
        env: { POLITBURO_ENROLMENT_CODE: await issue("payments/worker"), POLITBURO_SESSION_LINK: "none" },
      });

      expect(enrolled.exit).toBe(EXIT.ok);
      const told = enrolled.stderr
        .split("\n")
        .filter((each) => each.includes("POLITBURO_SESSION_LINK") || each.includes("session_link"));
      expect(told).toEqual([json ? JSON.stringify({ warning: { code: "session_link_not_sent" } }) : line]);
      expect(enrolled.stderr).not.toContain("unset");
      expect(callsTo("report_in", before)[0]?.headers["politburo-session-link"]).toBe(undefined);
    }
  });

  it("writes one error object, and no word of the link, when an enrol --json with a link that does not check is refused (#309)", async () => {
    const { issue } = await workspace();
    const code = await issue("payments/worker");
    const env = { POLITBURO_ENROLMENT_CODE: code, POLITBURO_SESSION_LINK: "none" };
    expect((await cli(join(root, "first-link"), ["enrol"], { env })).exit).toBe(EXIT.ok);

    const refused = await cli(join(root, "second-link"), ["enrol", "--json"], { env });

    expect(refused.exit).toBe(EXIT.refused);
    expect(refused.stderr.endsWith("\n")).toBe(true);
    const lines = refused.stderr.slice(0, -1).split("\n");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ error: { code: "enrolment_code_used" } });
  });

  it("writes only the stop, and no word of the link, when an old code run again with a link that does not check meets a later session (#309)", async () => {
    const { issue } = await workspace();
    const home = join(root, "replaced-link");
    const first = await issue("payments/worker");
    const env = (code: string) => ({ POLITBURO_ENROLMENT_CODE: code, POLITBURO_SESSION_LINK: "none" });
    expect((await cli(home, ["enrol"], { env: env(first) })).exit).toBe(EXIT.ok);
    expect((await cli(home, ["enrol"], { env: env(await issue("payments/worker")) })).exit).toBe(EXIT.ok);

    const old = await cli(home, ["enrol", "--json"], { env: env(first) });

    expect([old.exit, old.stderr]).toEqual([EXIT.stop, '{"error":{"code":"session_replaced","stop":true}}\n']);
  });

  it("says how many deliveries each position made in the last day, and none for one that sent nothing (#381)", async () => {
    const { enrol, positionOf } = await workspace();
    const lead = await enrol("payments/lead");
    await enrol("payments/worker");
    for (const body of ["one", "two"]) {
      const sent = await cli(lead.home, ["send", "--to", "payments/worker", "--body", body]);
      expect([sent.exit, sent.stderr]).toEqual([EXIT.ok, ""]);
    }

    const ran = await asAda(["positions", "--as-person"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    const [leadLine, workerLine] = ran.stdout.split("\n");
    expect(leadLine).toContain(`id ${lead.position}  generation 1  present  last heard `);
    expect(leadLine).toContain("  2 deliveries sent in the last day  no unread mail  ");
    expect(workerLine).toContain(`id ${positionOf("payments/worker")}  generation 1  present  last heard `);
    expect(workerLine).toContain("  no deliveries sent in the last day  2 unread, oldest ");
  });

  it("says one delivery in the singular, and nothing of a day's count a server before #381's step 4 does not give", async () => {
    const listed = (sentInDay?: number) => ({
      id: "p-1",
      key: "a/b",
      team: "a",
      role: "b",
      present: false,
      ...(sentInDay === undefined ? {} : { sentInDay }),
    });
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({ result: { positions: [listed(1), listed()], next: 2, more: false } }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person"]);

    expect(ran.stdout).toBe(
      "a/b  team a  role b  id p-1  unbound  not present  never heard from  1 delivery sent in the last day\n" +
        "a/b  team a  role b  id p-1  unbound  not present  never heard from\n",
    );
  });

  it("shows the control characters in a session's link, which is its text", async () => {
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [
                  {
                    id: "p-1",
                    key: "a/b",
                    team: "a",
                    role: "b",
                    present: false,
                    link: "https://a\u001b[2J\u009b\u007f/",
                  },
                ],
                next: 1,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person"]);

    expect(ran.stdout).toBe(
      "a/b  team a  role b  id p-1  unbound  not present  never heard from  link https://a\\x1b[2J\\u009b\\x7f/\n",
    );
  });

  it("prints present as the server gave it, and never a negative age", async () => {
    const { enrol } = await workspace();
    await enrol("payments/lead");
    // The window, 15 minutes, counts from a minute after the time kept.
    now += 16 * MINUTE + 1;

    const late = await asAda(["positions", "--as-person"]);
    // The CLI's clock behind the server's: the contact seems to come from the future.
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [
                  {
                    id: "p-1",
                    key: "a/b",
                    team: "a",
                    role: "b",
                    generation: 3,
                    lastHeardAt: now + 5_000,
                    present: true,
                  },
                ],
                next: 1,
                more: false,
              },
            }),
          }
        : undefined,
    );
    const ahead = await asAda(["positions", "--as-person"]);

    expect(late.stdout.split("\n")[0]).toContain("generation 1  not present  last heard 16m ago at");
    expect(ahead.stdout).toBe(
      `a/b  team a  role b  id p-1  generation 3  present  last heard 0s ago at ${new Date(now + 5_000).toISOString()}\n`,
    );
  });

  it("says how much mail waits unread and since when, when the binding last asked, whether it listens, and marks mail no listener reads", async () => {
    const position = (id: string, mail: object) => ({
      id,
      key: `a/${id}`,
      team: "a",
      role: "b",
      generation: 1,
      lastHeardAt: now - 60_000,
      present: true,
      mail,
    });
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [
                  position("read", {
                    unread: 2,
                    oldestUnreadAt: now - 3 * MINUTE,
                    lastAskedAt: now - 30_000,
                    listening: true,
                    unattended: false,
                  }),
                  position("gone", {
                    unread: 3,
                    oldestUnreadAt: now - 20 * MINUTE,
                    lastAskedAt: now - 40 * MINUTE,
                    listening: false,
                    unattended: true,
                    reason: "unread_without_listener",
                  }),
                  position("never", {
                    unread: 1,
                    oldestUnreadAt: now - 17 * MINUTE,
                    listening: false,
                    unattended: true,
                    reason: "unread_without_listener",
                  }),
                ],
                next: 3,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person"]);

    const heard = `last heard 60s ago at ${new Date(now - 60_000).toISOString()}`;
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      [
        `a/read  team a  role b  id read  generation 1  present  ${heard}  2 unread, oldest 3m ago  last asked 30s ago at ${new Date(now - 30_000).toISOString()}  listening`,
        `a/gone  team a  role b  id gone  generation 1  present  ${heard}  3 unread, oldest 20m ago  last asked 40m ago at ${new Date(now - 40 * MINUTE).toISOString()}  not listening  mail waiting, no listener: its session is present, tell it to listen`,
        `a/never  team a  role b  id never  generation 1  present  ${heard}  1 unread, oldest 17m ago  never asked for mail  not listening  mail waiting, no listener: its session is present, tell it to listen`,
        "",
      ].join("\n"),
    );
  });

  it.each([
    ["lapse", 1, "no listener asked since its mail lapsed"],
    ["lapse", 0, "no listener asked since its mail lapsed"],
    ["unread_without_listener", 1, "mail waiting, no listener"],
    ["future_reason", 1, "mail needs attention"],
    ["future_reason", 0, "mail needs attention"],
    [undefined, 1, "mail needs attention"],
    [undefined, 0, "mail needs attention"],
  ] as const)(
    "shows the server's mail reason %s with %i unread and never infers one from timestamps",
    async (reason, unread, warning) => {
      const mail = { unread, ...(unread ? { oldestUnreadAt: now - MINUTE } : {}), listening: false, unattended: true };
      const row = { id: "role", key: "a/role", team: "a", role: "b", generation: 1, present: true };
      interceptions.push((seen) =>
        seen.path.endsWith("/list_positions")
          ? {
              kind: "answer",
              status: 200,
              body: JSON.stringify({
                result: { positions: [{ ...row, mail: { ...mail, reason } }], next: 1, more: false },
              }),
            }
          : undefined,
      );
      const whole = await asAda(["positions", "--as-person"]);
      const waiting = await asAda(["positions", "--as-person", "--waiting"]);
      const json = await asAda(["positions", "--as-person", "--json"]);
      expect([whole.exit, waiting.exit, json.exit]).toEqual([EXIT.ok, EXIT.ok, EXIT.ok]);
      expect(whole.stdout).toContain(`${warning}: its session is present, tell it to listen`);
      expect(waiting.stdout).toBe(whole.stdout);
      for (const result of [whole, waiting, json]) expect(result.stdout + result.stderr).not.toContain("future_reason");
      expect(JSON.parse(json.stdout).positions[0].mail).toEqual(
        reason === undefined || reason === "future_reason" ? mail : { ...mail, reason },
      );
    },
  );

  it("still refuses a non-string mail reason", async () => {
    const mail = { unread: 0, listening: false, unattended: true, reason: 42 };
    const row = { id: "role", key: "a/role", team: "a", role: "b", present: false, mail };
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({ result: { positions: [row], next: 1, more: false } }),
          }
        : undefined,
    );
    const result = await asAda(["positions", "--as-person"]);
    expect(result.exit).toBe(EXIT.fault);
    expect(result.stdout).toBe("");
  });

  it("lists with --waiting exactly the lines the whole list marks, each saying what a person can do (#309)", async () => {
    const position = <Mail extends { readonly unattended: boolean }>(
      id: string,
      given: { readonly generation?: number; readonly present: boolean },
      mail: Mail,
    ) => ({
      id,
      key: `a/${id}`,
      team: "a",
      role: "b",
      ...(given.generation === undefined ? {} : { generation: given.generation, lastHeardAt: now - 20 * MINUTE }),
      present: given.present,
      mail,
    });
    const waiting = {
      unread: 1,
      oldestUnreadAt: now - 30 * MINUTE,
      listening: false,
      unattended: true,
      reason: "unread_without_listener",
    };
    const listed = [
      position("quiet", { generation: 1, present: true }, { unread: 0, listening: false, unattended: false }),
      position(
        "heard",
        { generation: 1, present: true },
        { ...waiting, lastAskedAt: now - MINUTE, listening: true, unattended: false },
      ),
      position("deaf", { generation: 1, present: true }, waiting),
      position("gone", { generation: 2, present: false }, waiting),
      position("empty", { present: false }, waiting),
      { ...position("over", { present: false }, { ...waiting, takenUnfinished: 0 }), retiredIn: 3 },
      {
        ...position(
          "taken",
          { present: false },
          { unread: 0, takenUnfinished: 7, listening: false, unattended: false },
        ),
        retiredIn: 3,
      },
      { ...position("older", { present: false }, waiting), retiredIn: 3 },
      { ...position("drain", { generation: 1, present: false }, waiting), drainingSince: now - 40 * MINUTE },
      // A lapse that stands with its mail read since: marked until an ask, and named as a lapse, not as mail waiting.
      position(
        "lapsed",
        { generation: 1, present: true },
        { unread: 0, listening: false, unattended: true, reason: "lapse" },
      ),
      // Mail too new to mark, with no listener: the server's mark, not one worked out here, decides.
      position(
        "fresh",
        { generation: 1, present: true },
        { ...waiting, oldestUnreadAt: now - MINUTE, unattended: false },
      ),
    ];
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: { positions: listed, next: 7, more: false } }) }
        : undefined,
    );

    const whole = await asAda(["positions", "--as-person"]);
    const filtered = await asAda(["positions", "--as-person", "--waiting"]);
    const json = await asAda(["positions", "--as-person", "--waiting", "--json"]);

    expect([whole.exit, filtered.exit, json.exit, filtered.stderr]).toEqual([EXIT.ok, EXIT.ok, EXIT.ok, ""]);
    const marked = whole.stdout
      .split("\n")
      .filter((line) => line.includes("mail waiting, no listener") || line.includes("no listener asked since"));
    expect(filtered.stdout).toBe(marked.map((line) => `${line}\n`).join(""));
    expect(filtered.stdout.split("\n").map((line) => line.split("  ")[0])).toEqual([
      "a/deaf",
      "a/gone",
      "a/empty",
      "a/over",
      "a/older",
      "a/drain",
      "a/lapsed",
      "",
    ]);
    expect(whole.stdout).toMatch(
      /a\/taken .*no unread mail .*7 taken but unfinished.*will not go back.*send again.*not listening\n/,
    );
    expect(filtered.stdout).not.toContain("a/taken");
    expect(filtered.stdout).toMatch(/a\/older .*mail waiting, no listener: it is retired\n/);
    expect(filtered.stdout).toContain("a/deaf  team a  role b  id deaf  generation 1  present");
    expect(filtered.stdout).toMatch(/a\/deaf .*mail waiting, no listener: its session is present, tell it to listen\n/);
    expect(filtered.stdout).toMatch(/a\/gone .*mail waiting, no listener: its session is not present, open it again\n/);
    expect(filtered.stdout).toMatch(
      /a\/empty .*mail waiting, no listener: no session holds it, give it one with an invite\n/,
    );
    expect(filtered.stdout).toMatch(
      /a\/over .*mail waiting, no listener: it is retired: `end-drain` with its id returns any mail a cut-off end left\n/,
    );
    expect(filtered.stdout).toMatch(
      /a\/drain .*mail waiting, no listener: its session is not present, open it again to hand over {2}no session present to hand over: a topology owner may end its drain with `end-drain`\n/,
    );
    expect(filtered.stdout).toMatch(
      /a\/lapsed .* no unread mail {2}never asked for mail {2}not listening {2}no listener asked since its mail lapsed: its session is present, tell it to listen\n/,
    );
    expect(filtered.stdout).not.toMatch(/a\/lapsed .*mail waiting/);
    expect(JSON.parse(json.stdout)).toEqual({
      positions: listed.filter((each) => each.mail.unattended),
      next: 7,
      more: false,
    });
  });

  it("counts unread mail past the page bound only in the pages read, and says so", async () => {
    pagesUntil(POSITIONS_PAGES_MAX + 1, {
      unread: 1,
      listening: true,
      unattended: false,
      oldestUnreadAt: now - 5 * 60_000,
    });

    const ran = await asAda(["positions", "--as-person", "--waiting"]);

    expect([ran.exit, ran.calls]).toEqual([EXIT.ok, POSITIONS_PAGES_MAX]);
    expect(ran.stdout).toBe(
      `No position in the first ${POSITIONS_PAGES_MAX} pages has mail waiting with nobody listening.\nA position is listed once its mail has waited about 16 minutes and no listener has asked for about 20. Once it has been listed for about 15 minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; mail a new session leaves unread can list it again as the sentence before says.\n${POSITIONS_PAGES_MAX} positions in the first ${POSITIONS_PAGES_MAX} pages have unread mail now, the oldest for 5m.\n`,
    );
  });

  it("says with --waiting past the page bound only that none of the pages read waits", async () => {
    pagesUntil(POSITIONS_PAGES_MAX + 1, { unread: 0, listening: false, unattended: false });

    const ran = await asAda(["positions", "--as-person", "--waiting"]);

    expect([ran.exit, ran.calls]).toEqual([EXIT.ok, POSITIONS_PAGES_MAX]);
    expect(ran.stdout).toBe(
      `No position in the first ${POSITIONS_PAGES_MAX} pages has mail waiting with nobody listening.\nA position is listed once its mail has waited about 16 minutes and no listener has asked for about 20. Once it has been listed for about 15 minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; mail a new session leaves unread can list it again as the sentence before says.\n`,
    );
    expect(ran.stderr).toBe(
      `politburo: more positions may follow: positions stops after ${POSITIONS_PAGES_MAX} pages of the server's.\n`,
    );
  });

  it("says with --waiting how many positions have mail not yet marked, and for how long the oldest has waited", async () => {
    now = 50 * 60_000;
    const row = (id: string, mail: object) => ({ id, key: `t/${id}`, team: "t", role: "r", present: true, mail });
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [
                  row("newer", { unread: 1, oldestUnreadAt: now - 3 * 60_000, listening: false, unattended: false }),
                  row("none", { unread: 0, listening: true, unattended: false }),
                  row("older", { unread: 2, oldestUnreadAt: now - 9 * 60_000, listening: true, unattended: false }),
                ],
                next: 3,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person", "--waiting"]);

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.ok,
      "No position has mail waiting with nobody listening.\nA position is listed once its mail has waited about 16 minutes and no listener has asked for about 20. Once it has been listed for about 15 minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; mail a new session leaves unread can list it again as the sentence before says.\n2 positions have unread mail now, the oldest for 9m.\n",
      "",
    ]);
  });

  it("says with --waiting that no position waits and when one would be, and ends 0, for the topology named", async () => {
    const { enrol } = await workspace();
    await enrol("payments/lead");
    const before = server.seen.length;

    // A person with several topologies names each, as the whole list takes it.
    const ran = await asAda(["positions", "--as-person", "--waiting", "--topology", "build"]);

    expect([ran.exit, ran.stdout, ran.stderr]).toEqual([
      EXIT.ok,
      "No position has mail waiting with nobody listening.\nA position is listed once its mail has waited about 16 minutes and no listener has asked for about 20. Once it has been listed for about 15 minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; mail a new session leaves unread can list it again as the sentence before says.\n",
      "",
    ]);
    expect(callsTo("list_positions", before).map((call) => JSON.parse(call.body))).toEqual([
      { topology: "build", after: 0 },
    ]);
  });

  it("lists a position with --waiting only once its mail has waited a millisecond past the gap, as the whole list marks it", async () => {
    const { world, enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const sentAt = now;
    const sent = await world.post(
      "send",
      {
        commandId: nextId("send"),
        topology: "build",
        to: { kind: "position", position: lead.position },
        kind: "direct",
        body: "Cut the release.",
      },
      { ...ADA, now },
    );
    expect(sent.status).toBe(200);

    const at = async (time: number) => {
      now = time;
      const whole = await asAda(["positions", "--as-person"]);
      const filtered = await asAda(["positions", "--as-person", "--waiting"]);
      expect([whole.exit, filtered.exit]).toEqual([EXIT.ok, EXIT.ok]);
      return { whole: whole.stdout, filtered: filtered.stdout };
    };
    const gap = PRESENCE_WINDOW + CONTACT_GRANULARITY;
    const atGap = await at(sentAt + gap);
    const past = await at(sentAt + gap + 1);

    expect(atGap.whole).not.toContain("mail waiting, no listener");
    // The line's minutes are this gap, read from the same constants.
    expect(gap).toBe(16 * 60_000);
    expect(atGap.filtered).toBe(
      "No position has mail waiting with nobody listening.\nA position is listed once its mail has waited about 16 minutes and no listener has asked for about 20. Once it has been listed for about 15 minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; mail a new session leaves unread can list it again as the sentence before says.\n1 position has unread mail now, the oldest for 16m.\n",
    );
    const marked = past.whole.split("\n").filter((line) => line.includes("mail waiting, no listener"));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(
      /^payments\/lead .*1 unread.*not listening {2}mail waiting, no listener: its session is not present, open it again$/,
    );
    expect(past.filtered).toBe(`${marked[0]}\n`);
  });

  it("refuses with --waiting to answer from a server that does not report whose mail waits, and ends 1 (#309)", async () => {
    // A server from before #256 sends an owner no `mail`; a row without it is not a row whose mail does not wait.
    const row = (id: string) => ({ id, key: `a/${id}`, team: "a", role: "b", present: false });
    const reported = {
      ...row("told"),
      mail: { unread: 1, oldestUnreadAt: now - 30 * MINUTE, listening: false, unattended: true },
    };
    let listed: readonly object[] = [row("old"), row("older")];
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? { kind: "answer", status: 200, body: JSON.stringify({ result: { positions: listed, next: 2, more: false } }) }
        : undefined,
    );
    const said =
      "this server does not report whose mail waits, so --waiting cannot say: list the positions without it.";

    const plain = await asAda(["positions", "--as-person", "--waiting"]);
    const json = await asAda(["positions", "--as-person", "--waiting", "--json"]);
    const whole = await asAda(["positions", "--as-person"]);
    listed = [reported, row("old")];
    const mixed = await asAda(["positions", "--as-person", "--waiting"]);

    expect([plain.exit, plain.stdout, plain.stderr]).toEqual([EXIT.refused, "", `politburo: ${said}\n`]);
    expect([json.exit, json.stdout, JSON.parse(json.stderr)]).toEqual([
      EXIT.refused,
      "",
      { error: { code: "mail_not_reported", message: said } },
    ]);
    // Without --waiting the list claims nothing of mail, and is printed as before.
    expect([whole.exit, whole.stdout.split("\n").length - 1]).toEqual([EXIT.ok, 2]);
    // One row the server reported does not vouch for the others.
    expect([mixed.exit, mixed.stdout, mixed.stderr]).toEqual([EXIT.refused, "", `politburo: ${said}\n`]);
  });

  it("refuses --waiting without --as-person in a home with no session, naming --as-person, before calling", async () => {
    const before = server.seen.length;

    const bare = await asAda(["positions", "--waiting"]);
    const named = await asAda(["positions", "--waiting", "--topology", "build"]);

    for (const ran of [bare, named]) {
      expect([ran.exit, ran.stdout]).toEqual([EXIT.usage, ""]);
      expect(ran.stderr).toBe(
        "politburo: --waiting is for --as-person: a topology owner's list is the one that says whose mail waits.\n",
      );
    }
    expect(server.seen.length).toBe(before);
  });

  it("refuses --waiting for a session, before calling: it is an owner's list", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");

    const ran = await lead.as(["positions", "--waiting"]);

    expect([ran.exit, ran.stdout, ran.calls]).toEqual([EXIT.usage, "", 0]);
    expect(ran.stderr).toContain("--waiting is for --as-person");
  });

  it("says a draining position drains and since when, after its binding, and says nothing of it for one that does not", async () => {
    const position = (id: string, drain: object) => ({
      id,
      key: `a/${id}`,
      team: "a",
      role: "b",
      generation: 1,
      ...drain,
      lastHeardAt: now - 60_000,
      present: true,
      mail: { unread: 0, listening: false, unattended: false },
    });
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [position("ending", { drainingSince: now - 5 * MINUTE }), position("staying", {})],
                next: 2,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person"]);

    const heard = `last heard 60s ago at ${new Date(now - 60_000).toISOString()}`;
    const rest = `present  ${heard}  no unread mail  never asked for mail  not listening`;
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      [
        `a/ending  team a  role b  id ending  generation 1  draining for 5m, since ${new Date(now - 5 * MINUTE).toISOString()}  ${rest}`,
        `a/staying  team a  role b  id staying  generation 1  ${rest}`,
        "",
      ].join("\n"),
    );
  });

  it("says a retired position is retired and in which version, and names end-drain for a drain no session is present to hand over (#258)", async () => {
    const position = (id: string, given: object) => ({
      id,
      key: `a/${id}`,
      team: "a",
      role: "b",
      ...given,
      mail: { unread: 0, listening: false, unattended: false },
    });
    const since = now - 5 * MINUTE;
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [
                  position("gone", { drainingSince: since, retiredIn: 3, present: false }),
                  position("absent", { generation: 1, drainingSince: since, present: false }),
                  position("here", { generation: 1, drainingSince: since, lastHeardAt: now - 60_000, present: true }),
                ],
                next: 3,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person"]);

    const draining = `draining for 5m, since ${new Date(since).toISOString()}`;
    const mail = "no unread mail  never asked for mail  not listening";
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      [
        `a/gone  team a  role b  id gone  unbound  retired at topology version 3  not present  never heard from  ${mail}`,
        `a/absent  team a  role b  id absent  generation 1  ${draining}  not present  never heard from  ${mail}  no session present to hand over: a topology owner may end its drain with \`end-drain\``,
        `a/here  team a  role b  id here  generation 1  ${draining}  present  last heard 60s ago at ${new Date(now - 60_000).toISOString()}  ${mail}`,
        "",
      ].join("\n"),
    );
  });

  it("tells an owner when a drain given a limit expires, and that its limit passed once it has (#297)", async () => {
    const position = (id: string, given: object) => ({
      id,
      key: `a/${id}`,
      team: "a",
      role: "b",
      generation: 1,
      drainingSince: now - 5 * MINUTE,
      present: false,
      ...given,
      mail: { unread: 0, listening: false, unattended: false },
    });
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [
                  position("later", { drainEndsBy: now + 60 * MINUTE }),
                  position("now", { drainEndsBy: now }),
                  position("passed", { drainEndsBy: now - 2 * MINUTE }),
                  position("open", {}),
                ],
                next: 4,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person"]);

    const since = `draining for 5m, since ${new Date(now - 5 * MINUTE).toISOString()}`;
    const rest =
      "not present  never heard from  no unread mail  never asked for mail  not listening  no session present to hand over: a topology owner may end its drain with `end-drain`";
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      [
        `a/later  team a  role b  id later  generation 1  ${since}  expiring in 60m, at ${new Date(now + 60 * MINUTE).toISOString()}  ${rest}`,
        `a/now  team a  role b  id now  generation 1  ${since}  expiring in 0s, at ${new Date(now).toISOString()}  ${rest}`,
        `a/passed  team a  role b  id passed  generation 1  ${since}  its limit passed 2m ago at ${new Date(now - 2 * MINUTE).toISOString()}, so it expires  ${rest}`,
        `a/open  team a  role b  id open  generation 1  ${since}  ${rest}`,
        "",
      ].join("\n"),
    );
  });

  it("tells an age in seconds, minutes, hours and days, each up to its bound and the next past it", () => {
    const second = 1_000;
    const hour = 60 * MINUTE;
    expect(
      [-1, 0, 999, 119_999, 120_000, 120 * MINUTE - 1, 120 * MINUTE, 48 * hour - 1, 48 * hour, 30 * 24 * hour].map(age),
    ).toEqual(["0s", "0s", "0s", "119s", "2m", "119m", "2h", "47h", "2d", "30d"]);
    expect(age(59 * second)).toBe("59s");
  });

  it("gives the positions as the server gave them with --json", async () => {
    const { enrol, positionOf } = await workspace();
    const lead = await enrol("payments/lead");

    const ran = await asAda(["positions", "--as-person", "--json"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(ran.stdout)).toEqual({
      positions: [
        {
          id: lead.position,
          key: "payments/lead",
          team: "payments",
          role: "lead",
          generation: 1,
          lastHeardAt: START,
          present: true,
          mail: { unread: 0, listening: false, unattended: false },
          sentInDay: 0,
        },
        {
          id: positionOf("payments/worker"),
          key: "payments/worker",
          team: "payments",
          role: "worker",
          present: false,
          mail: { unread: 0, listening: false, unattended: false },
          sentInDay: 0,
        },
      ],
      next: expect.any(Number),
      more: false,
    });
  });

  // Pages the test answers itself: page n holds one position, and says more follow while n < last.
  function pagesUntil(last: number, mail?: object): void {
    interceptions.push((seen) => {
      if (!seen.path.endsWith("/list_positions")) return undefined;
      const after = Number(JSON.parse(seen.body).after);
      const page = after + 1;
      return {
        kind: "answer",
        status: 200,
        body: JSON.stringify({
          result: {
            positions: [
              {
                id: `p-${page}`,
                key: `t/r-${page}`,
                team: "t",
                role: "r",
                present: false,
                ...(mail === undefined ? {} : { mail }),
              },
            ],
            next: page,
            more: page < last,
          },
        }),
      };
    });
  }

  it("pages until no more follow, up to the bound: at the bound it needs no more", async () => {
    pagesUntil(POSITIONS_PAGES_MAX);

    const ran = await asAda(["positions", "--as-person"]);

    expect([ran.exit, ran.stderr, ran.calls]).toEqual([EXIT.ok, "", POSITIONS_PAGES_MAX]);
    expect(ran.stdout.trimEnd().split("\n")).toHaveLength(POSITIONS_PAGES_MAX);
    expect(callsTo("list_positions").map((seen) => JSON.parse(seen.body).after)).toEqual(
      Array.from({ length: POSITIONS_PAGES_MAX }, (_, index) => index),
    );
  });

  it("stops at the bound with positions still following, and says more may follow", async () => {
    pagesUntil(POSITIONS_PAGES_MAX + 1);

    const ran = await asAda(["positions", "--as-person"]);
    const json = await asAda(["positions", "--as-person", "--json"]);

    expect([ran.exit, ran.calls]).toEqual([EXIT.ok, POSITIONS_PAGES_MAX]);
    expect(ran.stdout.trimEnd().split("\n")).toHaveLength(POSITIONS_PAGES_MAX);
    expect(ran.stderr).toBe(
      `politburo: more positions may follow: positions stops after ${POSITIONS_PAGES_MAX} pages of the server's.\n`,
    );
    expect([json.stderr, JSON.parse(json.stdout).more, JSON.parse(json.stdout).next]).toEqual([
      "",
      true,
      POSITIONS_PAGES_MAX,
    ]);
  });

  it("shows the control characters in the server's text", async () => {
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [{ id: "p-1", key: "a/b\nc", team: "a\u001b[2J", role: "b\u009b", present: false }],
                next: 1,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await asAda(["positions", "--as-person"]);
    const json = await asAda(["positions", "--as-person", "--json"]);

    expect(ran.stdout).toBe(
      "a/b\\x0ac  team a\\x1b[2J  role b\\u009b  id p-1  unbound  not present  never heard from\n",
    );
    expect(json.stdout).toContain('"role":"b\\u009b"');
  });

  it("is refused, with the code and a sentence, for a person who is not an owner", async () => {
    await workspace();

    const ran = await cli(join(root, "bea"), ["positions", "--as-person"], {
      env: { POLITBURO_OWNER_TOKEN: BEA_TOKEN },
    });

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(
      `politburo: refused: position_list_not_owner\n${REFUSAL_SENTENCES.position_list_not_owner}\n`,
    );
  });

  it("is a usage error, calling nothing, without a topology, with --position, or with an argument", async () => {
    const withPosition = await asAda(["positions", "--as-person", "--position", "p-1"]);
    const noTopology = await cli(join(root, "ada"), ["positions", "--as-person"], {
      env: { POLITBURO_OWNER_TOKEN: ADA_TOKEN, POLITBURO_TOPOLOGY: "" },
    });
    const argument = await asAda(["positions", "--as-person", "pasted.secret"]);

    expect([withPosition.exit, withPosition.stdout]).toEqual([EXIT.usage, ""]);
    expect(withPosition.stderr).toContain("--as-person acts as a person, who holds none");
    expect([noTopology.exit, noTopology.stderr]).toEqual([
      EXIT.usage,
      "politburo: No topology: set POLITBURO_TOPOLOGY or pass --topology.\n",
    ]);
    expect(argument.exit).toBe(EXIT.usage);
    expect(argument.stderr).not.toContain("pasted");
    expect(server.seen).toEqual([]);
  });
});

describe("positions, with a closed output (#285)", () => {
  it("ends with the fault code for a session and a person, and says running it again reads it again", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const said =
      "politburo: the answer could not be written to standard output (ENOSPC). Run the command again to print it.\n";

    const session = await lead.as(["positions"], { outputClosed: true });
    const person = await cli(join(root, "ada"), ["positions", "--as-person", "--json"], {
      env: { POLITBURO_OWNER_TOKEN: ADA_TOKEN },
      outputClosed: true,
    });

    expect([session.exit, session.stdout, session.stderr]).toEqual([EXIT.fault, "", said]);
    expect([person.exit, person.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(person.stderr)).toEqual({ error: { code: "output_closed", reason: "ENOSPC" } });
  });
});

describe("positions, as a session", () => {
  it("lists the session's own position and each it may direct, saying so, with the session token and its topology", async () => {
    const { enrol, positionOf } = await workspace();
    const lead = await enrol("payments/lead");
    now += 90_000;
    const before = server.seen.length;

    const ran = await lead.as(["positions"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      [
        // Its own line says it was heard from now: the list is itself a contact.
        `payments/lead  team payments  role lead  id ${lead.position}  generation 1  present  last heard 0s ago at 2026-12-17T09:01:30.000Z  this session`,
        `payments/worker  team payments  role worker  id ${positionOf("payments/worker")}  unbound  not present  never heard from  may direct`,
        "",
      ].join("\n"),
    );
    const [call] = callsTo("list_positions", before);
    expect(call?.headers.authorization).toMatch(/^Bearer /);
    expect(JSON.parse(call?.body ?? "")).toEqual({ topology: "build", after: 0 });
  });

  it("says a position the session may only message is one it may message", async () => {
    const { enrol, positionOf } = await workspace();
    const worker = await enrol("payments/worker");

    const ran = await worker.as(["positions"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout.split("\n")[0]).toBe(
      `payments/lead  team payments  role lead  id ${positionOf("payments/lead")}  unbound  not present  never heard from  may message`,
    );
    expect(ran.stdout.split("\n")[1]).toMatch(/^payments\/worker .* this session$/);
  });

  it("says a draining position drains and since when, between its binding and its presence", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? {
            kind: "answer",
            status: 200,
            body: JSON.stringify({
              result: {
                positions: [
                  {
                    id: "ending",
                    key: "a/ending",
                    team: "a",
                    role: "b",
                    generation: 1,
                    drainingSince: now - 5 * MINUTE,
                    present: false,
                    addressing: "direct",
                  },
                ],
                next: 1,
                more: false,
              },
            }),
          }
        : undefined,
    );

    const ran = await lead.as(["positions"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(ran.stdout).toBe(
      `a/ending  team a  role b  id ending  generation 1  draining for 5m, since ${new Date(now - 5 * MINUTE).toISOString()}  not present  never heard from  may direct\n`,
    );
  });

  it("gives the server's answer, how each may be addressed included, with --json", async () => {
    const { enrol, positionOf } = await workspace();
    const lead = await enrol("payments/lead");

    const ran = await lead.as(["positions", "--json"]);

    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    expect(JSON.parse(ran.stdout).positions).toEqual([
      {
        id: lead.position,
        key: "payments/lead",
        team: "payments",
        role: "lead",
        generation: 1,
        lastHeardAt: START,
        present: true,
        addressing: "self",
      },
      {
        id: positionOf("payments/worker"),
        key: "payments/worker",
        team: "payments",
        role: "worker",
        present: false,
        addressing: "direct",
      },
    ]);
  });

  it("acts as the session, not a person, when an owner token is in the environment without --as-person", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const before = server.seen.length;

    const ran = await lead.as(["positions"], { env: { POLITBURO_OWNER_TOKEN: ADA_TOKEN } });

    expect(ran.exit).toBe(EXIT.ok);
    expect(ran.stdout).toContain("this session");
    expect(callsTo("list_positions", before)[0]?.headers.authorization).toMatch(/^Bearer /);
  });

  it("ends with the stop code when a later session holds the position", async () => {
    const { enrol } = await workspace();
    const first = await enrol("payments/lead");
    await enrol("payments/lead", join(root, "second"));

    const ran = await first.as(["positions"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.stop, ""]);
    expect(ran.stderr).toBe(
      `politburo: this session must stop (session_replaced): ${REFUSAL_SENTENCES.session_replaced}\n`,
    );
  });

  it("is refused, with the code and a sentence, when the server does not know the session in its topology", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    interceptions.push((seen) =>
      seen.path.endsWith("/list_positions")
        ? { kind: "answer", status: 404, body: JSON.stringify({ error: { code: "position_list_session_unknown" } }) }
        : undefined,
    );

    const ran = await lead.as(["positions"]);

    expect([ran.exit, ran.stdout]).toEqual([EXIT.refused, ""]);
    expect(ran.stderr).toBe(
      `politburo: refused: position_list_session_unknown\n${REFUSAL_SENTENCES.position_list_session_unknown}\n`,
    );
  });

  it("is a usage error, calling nothing, with --topology, or with no session enrolled", async () => {
    const { enrol } = await workspace();
    const lead = await enrol("payments/lead");
    const before = server.seen.length;

    const topology = await lead.as(["positions", "--topology", "build"]);
    const none = await cli(join(root, "nobody"), ["positions"]);

    expect([topology.exit, topology.stdout]).toEqual([EXIT.usage, ""]);
    expect(topology.stderr).toBe(
      "politburo: --topology is for --as-person: a session acts in the topology it enrolled in.\n",
    );
    expect([none.exit, none.stdout]).toEqual([EXIT.usage, ""]);
    expect(none.stderr).toContain("run politburo join with an invite, or politburo enrol with a code, first");
    expect(server.seen.length).toBe(before);
  });
});

// The search covers every byte every test above wrote to either stream. It
// first finds ids that are printed, so a search that finds nothing is not a
// search that could not find anything.
afterAll(() => {
  const everything = written.join("");
  expect(printedIds.size).toBeGreaterThanOrEqual(2);
  for (const id of printedIds) expect(everything).toContain(id);
  expect(secrets.size).toBeGreaterThan(5);
  for (const secret of secrets) {
    expect(everything).not.toContain(secret);
    // No part of it either: every run of 16 characters of its secret part,
    // a token's or a code's authentication code, or an owner token whole.
    const mac = secret.slice(secret.lastIndexOf(".") + 1);
    expect(mac.length).toBeGreaterThanOrEqual(32);
    for (let start = 0; start + 16 <= mac.length; start += 1) {
      expect(everything).not.toContain(mac.slice(start, start + 16));
    }
  }
});
