import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  Secret,
  topologyName,
} from "@politburo/core";
import { giveDrain } from "@politburo/core/test-support/draining-session";
import { type Interception, type LoopbackServer, loopbackServer } from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { workspaceId } from "../configuration/configuration.ts";
import { EXIT } from "../exit-code/exit-code.ts";
import { POSITION_RETIRED } from "../hook/standing-instructions.ts";
import { inviteText } from "../invite/invite.ts";
import type { Io } from "../io/io.ts";
import { thisMachine } from "../machine/machine.ts";
import { REFUSAL_SENTENCES } from "../refusal/refusal.ts";
import { run } from "../run/run.ts";
import { KEPT_BINDING_FORMAT } from "../state/kept-binding.ts";
import { KEPT_HEARTBEAT_FORMAT } from "../state/kept-heartbeat.ts";

// Given a lead and a worker that enrolled with the CLI, and a re-apply that
// leaves the worker's position draining, when the worker runs `hand-over` or
// an owner runs `end-drain`, then the position retires, and the worker's
// session is told to stop, by the command that ended it and by every call
// after (#258). The drain is given as the events a re-apply records.

const ADA_TOKEN = "ada-owner-token-for-tests-only-5e1b7c3d9f";
const BEA_TOKEN = "bea-owner-token-for-tests-only-8a4f2e6c1d";
const ADA = { person: ADA_TOKEN } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const NOW = Date.UTC(2026, 11, 23, 9, 0, 0);

let server: LoopbackServer;
let root: string;
let intercept: ((path: string) => Interception | undefined) | undefined;
let ids = 0;

// Whether standard output takes nothing written with `print`, its reader gone or its disk full.
let outputClosed = false;

beforeEach(async () => {
  outputClosed = false;
  intercept = undefined;
  server = await loopbackServer({ intercept: (seen) => intercept?.(seen.path), now: () => NOW });
  server.world("acme").host.identity.signIn(ADA_TOKEN, "ada");
  server.world("acme").host.identity.signIn(BEA_TOKEN, "bea");
  root = mkdtempSync(join(tmpdir(), "politburo-hand-over-"));
});
afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };

async function cli(
  home: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
  stdin = "",
  at = NOW,
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  let clock = at;
  const io: Io = {
    argv,
    env: {
      POLITBURO_URL: server.url,
      POLITBURO_WORKSPACE: "acme",
      POLITBURO_HOME: home,
      POLITBURO_TOPOLOGY: "build",
      ...env,
    },
    stdinIsTerminal: false,
    stdin: () => Promise.resolve(new TextEncoder().encode(stdin)),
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
    // A sleep moves the run's own clock, so a hook that waits for a time to pass ends.
    sleep: (milliseconds) => {
      clock += milliseconds;
      return Promise.resolve();
    },
    now: () => clock,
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

const asAda = (argv: readonly string[]): Promise<Ran> =>
  cli(join(root, "ada"), argv, { POLITBURO_OWNER_TOKEN: ADA_TOKEN });
const asBea = (argv: readonly string[]): Promise<Ran> =>
  cli(join(root, "bea"), argv, { POLITBURO_OWNER_TOKEN: BEA_TOKEN });

function resultOf(answer: { readonly status: number; readonly body: unknown }): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

type Enrolled = { readonly position: string; readonly home: string };

/** `build` applied by Ada, a session enrolled with the CLI to each position, and, unless asked not to, the worker draining. */
async function enrolled(drain: "drain" | "no drain" = "drain"): Promise<{ lead: Enrolled; worker: Enrolled }> {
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
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: `issue-${key.replace("payments/", "")}`, topology: "build", position },
          { ...ADA, now: NOW },
        ),
      ),
    );
    const home = join(root, key.replace("payments/", ""));
    const ran = await cli(home, ["enrol"], { POLITBURO_ENROLMENT_CODE: issued.code });
    expect([ran.exit, ran.stderr]).toEqual([EXIT.ok, ""]);
    return { position, home };
  };
  const lead = await enrol("payments/lead");
  const worker = await enrol("payments/worker");
  if (drain === "drain") await giveDrain(world, { lead: lead.position, worker: worker.position, generation: 1 }, NOW);
  return { lead, worker };
}

const stopKept = (session: Enrolled): unknown =>
  JSON.parse(readFileSync(join(session.home, "sessions", "acme", `${session.position}.stop.json`), "utf8"));

/** The session the harness names, bound to the worker's session as the session-start hook binds it. */
function bindSession(session: Enrolled): void {
  const folder = join(session.home, "sessions", "acme");
  const state = z
    .object({ server: z.string(), workspace: z.string(), position: z.string(), generation: z.int() })
    .parse(JSON.parse(readFileSync(join(folder, `${session.position}.json`), "utf8")));
  writeFileSync(
    join(folder, `${session.position}.binding-${state.generation}.json`),
    JSON.stringify({ format: KEPT_BINDING_FORMAT, ...state, session: "session-a" }),
  );
}

/** The stop hook as a turn of the bound session ends, held for the first time. */
const turnEnds = (session: Enrolled): Promise<Ran> =>
  cli(
    session.home,
    ["hook", "stop", "--hook-input"],
    {},
    JSON.stringify({ session_id: "session-a", hook_event_name: "Stop", stop_hook_active: false }),
  );

const handOverCalls = (): number => server.seen.filter((seen) => seen.path === "/w/acme/v1/hand_over").length;

describe("hand-over", () => {
  it("declares the hand-over, says the position is retired at the version that began the drain, and ends with 0", async () => {
    const { worker } = await enrolled();

    const ran = await cli(worker.home, ["hand-over"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `Handed over position ${worker.position}, which is retired at topology version 2. Stop working as it: send and ack nothing more as it, and do not arm its listener.\n`,
      stderr: "",
    });
    expect(handOverCalls()).toBe(1);
  });

  it("says it in JSON with --json", async () => {
    const { worker } = await enrolled();

    const ran = await cli(worker.home, ["hand-over", "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({
      position: worker.position,
      retired: true,
      handedOver: "now",
      retiredIn: 2,
    });
  });

  it("keeps the stop the next call would be told, so the hooks say to stop without a call", async () => {
    const { worker } = await enrolled();

    await cli(worker.home, ["hand-over"]);
    const before = server.seen.length;
    const status = await cli(worker.home, ["status"]);

    expect(stopKept(worker)).toMatchObject({ code: "session_position_retired" });
    expect(status.exit).toBe(EXIT.stop);
    expect(server.seen.length).toBe(before);
  });

  it("is told to stop at the next call, as the position retired", async () => {
    const { worker } = await enrolled();

    await cli(worker.home, ["hand-over"]);
    const heartbeat = await cli(worker.home, ["heartbeat"]);

    expect(heartbeat.exit).toBe(EXIT.stop);
    expect(heartbeat.stderr).toContain("session_position_retired");
  });

  it("run again after an answer lost on the way back, says the position is already retired and ends with 0", async () => {
    const { worker } = await enrolled();
    let lost = false;
    intercept = (path) => {
      if (path !== "/w/acme/v1/hand_over" || lost) return undefined;
      lost = true;
      return { kind: "lose" };
    };

    // The client asks again after the lost answer, and the token now stops by the position's state.
    const ran = await cli(worker.home, ["hand-over"]);
    const again = await cli(worker.home, ["hand-over"]);

    for (const each of [ran, again]) {
      expect(each).toEqual({
        exit: EXIT.ok,
        stdout: `Position ${worker.position} is already retired, by an earlier hand-over whose answer was lost, by an owner or admin ending its drain, or by its drain's limit running out. Nothing more is handed over. If whatever ended the drain, a hand-over, an owner or admin ending it or its limit running out, was cut off before it returned the uncollected mail, a server that finishes such returns itself does so within minutes, and on one that does not, that mail waits until a topology owner or admin runs \`end-drain\` for the position: tell your person so. Stop working as it: send and ack nothing more as it, and do not arm its listener.\n`,
        stderr: "",
      });
    }
    expect(handOverCalls()).toBe(3);
    expect(stopKept(worker)).toMatchObject({ code: "session_position_retired" });
  });

  it("says a position an owner already retired is retired, in JSON with --json", async () => {
    const { worker } = await enrolled();
    await asAda(["end-drain", "--position", worker.position]);

    const ran = await cli(worker.home, ["hand-over", "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({
      position: worker.position,
      retired: true,
      handedOver: "earlier",
      uncollected: "unknown",
    });
  });

  it("is refused for a position that holds its key, with the sentence for it, and keeps no stop", async () => {
    const { worker } = await enrolled("no drain");
    bindSession(worker);

    const ran = await cli(worker.home, ["hand-over"]);
    const turn = await turnEnds(worker);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toBe(`politburo: refused: position_not_draining\n${REFUSAL_SENTENCES.position_not_draining}\n`);
    expect(() => stopKept(worker)).toThrow(/ENOENT/);
    // The session goes on as its position, so the stop hook still holds its turn while no listener runs.
    expect(readdirSync(join(worker.home, "sessions", "acme"))).not.toContain(`${worker.position}.hand-over.json`);
    expect([turn.exit, turn.stdout]).toEqual([EXIT.ok, expect.stringContaining('"decision":"block"')]);
  });

  it("keeps that it ran before it sends, so a session whose every answer was lost is not told by the stop hook to arm its listener (#538)", async () => {
    const { worker } = await enrolled();
    bindSession(worker);
    intercept = (path) => (path === "/w/acme/v1/hand_over" ? { kind: "lose" } : undefined);

    const before = await turnEnds(worker);
    const ran = await cli(worker.home, ["hand-over"]);
    const after = await turnEnds(worker);

    expect([before.exit, before.stdout]).toEqual([EXIT.ok, expect.stringContaining('"decision":"block"')]);
    expect(ran.exit).toBe(EXIT.fault);
    // The server said nothing, so no stop is kept, and the other hooks and commands go on as they would.
    expect(() => stopKept(worker)).toThrow(/ENOENT/);
    expect(after).toEqual({ exit: EXIT.ok, stdout: "", stderr: "" });
  });

  it("is a usage error with no session kept, and calls nothing", async () => {
    const ran = await cli(join(root, "nobody"), ["hand-over"]);

    expect(ran.exit).toBe(EXIT.usage);
    expect(server.seen).toEqual([]);
  });
});

describe("a closed output (#285)", () => {
  // Node ends a process whose output went away with 1, a refusal's code; a
  // session that took it so would not know to stop.
  it("ends a hand-over with the fault code, and still says the position is retired and to stop", async () => {
    const { worker } = await enrolled();
    outputClosed = true;

    const ran = await cli(worker.home, ["hand-over"]);
    const again = await cli(worker.home, ["hand-over", "--json"]);
    const againPlain = await cli(worker.home, ["hand-over"]);

    expect(ran).toEqual({
      exit: EXIT.fault,
      stdout: "",
      stderr: `politburo: position ${worker.position} was handed over and is retired at topology version 2. Stop working as it: send and ack nothing more as it, and do not arm its listener. Its answer could not be written to standard output (EPIPE).\n`,
    });
    expect([again.exit, again.stdout]).toEqual([EXIT.fault, ""]);
    expect(JSON.parse(again.stderr)).toEqual({
      error: {
        code: "output_closed",
        reason: "EPIPE",
        position: worker.position,
        retired: true,
        handedOver: "earlier",
        uncollected: "unknown",
      },
    });
    expect(againPlain).toEqual({
      exit: EXIT.fault,
      stdout: "",
      stderr: `politburo: position ${worker.position} is retired. If whatever ended the drain, a hand-over, an owner or admin ending it or its limit running out, was cut off before it returned the uncollected mail, a server that finishes such returns itself does so within minutes, and on one that does not, that mail waits until a topology owner or admin runs \`end-drain\` for the position: tell your person so. Stop working as it: send and ack nothing more as it, and do not arm its listener. Its answer could not be written to standard output (EPIPE).\n`,
    });
    expect(stopKept(worker)).toMatchObject({ code: "session_position_retired" });
  });

  it("ends an end-drain with the fault code, and names the position retired", async () => {
    const { worker } = await enrolled();
    outputClosed = true;

    const ran = await asAda(["end-drain", "--position", worker.position]);
    const json = await asAda(["end-drain", "--position", worker.position, "--json"]);

    expect(ran).toEqual({
      exit: EXIT.fault,
      stdout: "",
      stderr: `politburo: the drain of position ${worker.position} was ended; it is retired at topology version 2. Running end-drain again is refused, since the position is retired, and still returns any of its mail a cut-off end left. Its answer could not be written to standard output (EPIPE).\n`,
    });
    // Run again, it is refused as retired, which a closed output does not change.
    expect(json.exit).toBe(EXIT.refused);
  });
});

describe("join again after a hand-over", () => {
  // A role invite is redeemed under a command id the home keeps, so a join run again gives back the session it
  // took. Once that session's position is retired, the replay would give a position no session holds again.
  it("reports in afresh with the same role invite, since the session it took is retired, and is answered as the server answers now", async () => {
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
    const lead = applied.positions.find((each) => each.key === "payments/lead")?.id ?? "";
    const issued = issuedRoleInviteAnswer.parse(
      resultOf(
        await world.post(
          "issue_role_invite",
          { commandId: "invite", topology: "build", team: "payments", role: "worker", uses: 1 },
          { ...ADA, now: NOW },
        ),
      ),
    );
    const workspace = workspaceId("acme");
    const topology = topologyName("build");
    if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
    const invite = inviteText({
      server: { base: server.url, workspace: workspace.value },
      topology: topology.value,
      code: new Secret(issued.code),
    }).reveal();
    const home = join(root, "worker");
    const joined = await cli(home, ["join", invite]);
    expect(joined.exit).toBe(EXIT.ok);
    const worker = /^It is position \S+ \(id (\S+)\)/m.exec(joined.stdout)?.[1] ?? "";
    await giveDrain(world, { lead, worker, generation: 1 }, NOW);
    expect((await cli(home, ["hand-over", "--position", worker])).exit).toBe(EXIT.ok);

    const again = await cli(home, ["join", invite]);

    const reportIns = server.seen.filter((seen) => seen.path === "/w/acme/v1/report_in");
    const ids = reportIns.map((seen) => z.object({ commandId: z.string() }).parse(JSON.parse(seen.body)).commandId);
    // The first join's, its replay, and the report-in sent afresh under a new id.
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    // Version 2 holds no worker, so the invite has no position to give, and the retired one is not given back.
    expect(again.exit).toBe(EXIT.refused);
    expect(again.stdout).not.toContain(worker);
  });
});

describe("enrol again after a hand-over", () => {
  // A code is used once, so the report-in sent afresh is refused as used: the session is told its position retired.
  it("is told the position is retired, not that the code is used, and ends with 3", async () => {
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
    const lead = applied.positions.find((each) => each.key === "payments/lead")?.id ?? "";
    const worker = applied.positions.find((each) => each.key === "payments/worker")?.id ?? "";
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: "issue-worker", topology: "build", position: worker },
          { ...ADA, now: NOW },
        ),
      ),
    );
    const home = join(root, "worker");
    const code = { POLITBURO_ENROLMENT_CODE: issued.code };
    expect((await cli(home, ["enrol"], code)).exit).toBe(EXIT.ok);
    await giveDrain(world, { lead, worker, generation: 1 }, NOW);
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);

    const again = await cli(home, ["enrol"], code);
    const third = await cli(home, ["enrol"], code);

    // The first enrol, the retired replay and the code sent afresh, then that id's stored refusal.
    expect(server.seen.filter((seen) => seen.path === "/w/acme/v1/report_in")).toHaveLength(4);
    for (const ran of [again, third]) {
      expect(ran.exit).toBe(EXIT.stop);
      expect(ran.stderr).toContain("session_position_retired");
      expect(ran.stderr).not.toContain(REFUSAL_SENTENCES.enrolment_code_used);
    }
  });
});

describe("join again after a hand-over, to a position the topology has again", () => {
  // A second worker the drain's version keeps, which the invite's second use can take.
  const TWO = {
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" }, workerb: { role: "worker" } } },
  };

  // A home that joined with a role invite, its session's position draining, and the worker the drain keeps.
  async function joinedAndDraining(seats: 2 | 3 = 2): Promise<{
    readonly world: ReturnType<typeof server.world>;
    readonly home: string;
    readonly invite: string;
    readonly worker: string;
    readonly free: string;
    readonly lead: string;
  }> {
    const world = server.world("acme");
    const document =
      seats === 2
        ? TWO
        : {
            topology: "build",
            teams: { payments: { ...TWO.teams.payments, workerc: { role: "worker" } } },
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
    const idOf = (key: string): string => applied.positions.find((each) => each.key === key)?.id ?? "";
    const issued = issuedRoleInviteAnswer.parse(
      resultOf(
        await world.post(
          "issue_role_invite",
          { commandId: "invite", topology: "build", team: "payments", role: "worker", uses: seats },
          { ...ADA, now: NOW },
        ),
      ),
    );
    const workspace = workspaceId("acme");
    const topology = topologyName("build");
    if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
    const invite = inviteText({
      server: { base: server.url, workspace: workspace.value },
      topology: topology.value,
      code: new Secret(issued.code),
    }).reveal();
    const home = join(root, "worker");
    const joined = await cli(home, ["join", invite]);
    const worker = /^It is position \S+ \(id (\S+)\)/m.exec(joined.stdout)?.[1] ?? "";
    // The invite takes the first free position by key, so the session holds `payments/worker`.
    expect(worker).toBe(idOf("payments/worker"));
    const free = idOf("payments/workerb");
    const kept = [{ name: "workerb", role: "worker", id: free }];
    if (seats === 3) kept.push({ name: "workerc", role: "worker", id: idOf("payments/workerc") });
    await giveDrain(world, { lead: idOf("payments/lead"), worker, generation: 1, kept }, NOW);
    return { world, home, invite, worker, free, lead: idOf("payments/lead") };
  }

  it("takes the free position and takes away the retired session's state and stop", async () => {
    const { world, home, invite, worker, free, lead } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    expect(readdirSync(folder)).toContain(`${worker}.stop.json`);
    // A session the home keeps for a position that is not retired stays.
    const code = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: "issue-lead", topology: "build", position: lead },
          { ...ADA, now: NOW },
        ),
      ),
    );
    expect((await cli(home, ["enrol"], { POLITBURO_ENROLMENT_CODE: code.code })).exit).toBe(EXIT.ok);

    const again = await cli(home, ["join", invite]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    const kept = readdirSync(folder);
    expect(kept).toContain(`${free}.json`);
    expect(kept).toContain(`${lead}.json`);
    expect(kept.filter((name) => name.startsWith(worker))).toEqual([]);
  });

  it("takes away the retired session's state when an owner ended the drain, which the session never heard", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    expect((await asAda(["end-drain", "--position", worker])).exit).toBe(EXIT.ok);

    const again = await cli(home, ["join", invite]);
    const heartbeat = await cli(home, ["heartbeat"]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(join(home, "sessions", "acme")).filter((name) => name.startsWith(worker))).toEqual([]);
    // One state left, so a command with no --position finds it.
    expect(heartbeat.exit).toBe(EXIT.ok);
  });

  it("names both positions when a new invite follows an end-drain the old session never heard", async () => {
    const { world, home, worker, free } = await joinedAndDraining();
    expect((await asAda(["end-drain", "--position", worker])).exit).toBe(EXIT.ok);
    expect((await cli(home, ["join", await newInvite(world)])).exit).toBe(EXIT.ok);
    const calls = server.seen.length;

    const unnamed = await cli(home, ["heartbeat"]);

    expect(unnamed.exit).toBe(EXIT.usage);
    expect(unnamed.stderr).toContain(`(${[worker, free].sort().join(", ")})`);
    expect(unnamed.stderr).toContain("Name this session's own with --position on each command");
    expect(server.seen.length).toBe(calls);
    expect((await cli(home, ["heartbeat", "--position", free])).exit).toBe(EXIT.ok);
  });

  for (const ending of ["hand-over", "end-drain"] as const) {
    it(`takes away the retired session's state at a join with a new invite, after ${ending}`, async () => {
      const { world, home, worker, free } = await joinedAndDraining();
      const ended =
        ending === "hand-over" ? await cli(home, ["hand-over"]) : await asAda(["end-drain", "--position", worker]);
      expect(ended.exit).toBe(EXIT.ok);
      // The session hears the end, so the stop beside its state says it is retired.
      if (ending === "end-drain") expect((await cli(home, ["heartbeat"])).exit).toBe(EXIT.stop);
      const issued = issuedRoleInviteAnswer.parse(
        resultOf(
          await world.post(
            "issue_role_invite",
            { commandId: "invite-new", topology: "build", team: "payments", role: "worker", uses: 1 },
            { ...ADA, now: NOW },
          ),
        ),
      );
      const workspace = workspaceId("acme");
      const topology = topologyName("build");
      if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
      const fresh = inviteText({
        server: { base: server.url, workspace: workspace.value },
        topology: topology.value,
        code: new Secret(issued.code),
      }).reveal();

      const again = await cli(home, ["join", fresh]);
      const heartbeat = await cli(home, ["heartbeat"]);

      expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
      expect(again.stdout).toContain(`(id ${free}): role`);
      expect(readdirSync(join(home, "sessions", "acme")).filter((name) => name.startsWith(worker))).toEqual([]);
      // One state left, so a command with no --position finds it.
      expect(heartbeat.exit).toBe(EXIT.ok);
    });
  }

  const month = 30 * 24 * 60 * 60 * 1000;

  async function retiredHome(held: "bound" | "told", fault?: "blocked" | "unreadable") {
    const { world, home, worker, free } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    const state = JSON.parse(readFileSync(join(folder, `${worker}.json`), "utf8"));
    const of = { format: KEPT_BINDING_FORMAT, server: state.server, workspace: state.workspace, position: worker };
    if (held === "bound") {
      writeFileSync(
        join(folder, `${worker}.binding-${state.generation}.json`),
        JSON.stringify({ ...of, generation: state.generation, session: "session-a" }),
      );
    } else {
      writeFileSync(join(folder, `${worker}.binding-told.json`), JSON.stringify({ ...of, told: ["session-a"] }));
    }
    const evidence = join(
      folder,
      held === "bound" ? `${worker}.binding-${state.generation}.json` : `${worker}.binding-told.json`,
    );
    const saved = readFileSync(evidence);
    if (fault === "unreadable") writeFileSync(evidence, "{");
    if (fault === "blocked") writeFileSync(join(home, "retirements"), "blocked");
    const fresh = await newInvite(world);
    const again = await cli(home, ["join", fresh]);
    expect(again.exit).toBe(EXIT.ok);
    return { home, worker, free, folder, fresh, again, evidence, saved };
  }

  const hookInput = JSON.stringify({ session_id: "session-a", source: "compact" });
  const start = ["hook", "session-start", "--hook-input"];
  for (const held of ["bound", "told"] as const) {
    it(`keeps a retirement notice for the ${held} session after removing its state`, async () => {
      const { home, worker, folder, free, again } = await retiredHome(held);
      expect(again.stderr).toBe("");
      expect(readdirSync(folder).filter((name) => name.startsWith(worker))).toEqual([]);
      expect((await cli(home, ["heartbeat"])).exit).toBe(EXIT.ok);
      const calls = server.seen.length;
      const compact = await cli(home, start, {}, hookInput);
      const tool = await cli(home, ["hook", "tool-use", "--hook-input"], {}, hookInput);
      for (const line of [compact.stdout, tool.stderr]) {
        expect(line).toContain(`position ${worker}`);
        expect(line).toContain("it is retired");
        expect(line).not.toContain("replaced");
        expect(line).not.toContain(free);
      }
      expect(tool.exit).toBe(2);
      expect(server.seen.length).toBe(calls);
      const other = await cli(home, start, {}, JSON.stringify({ session_id: "session-b" }));
      expect(other.stdout).toContain(free);
      expect(other.stdout).not.toContain("it is retired");
    });
  }

  for (const held of ["bound", "told"] as const) {
    it(`defers cleanup until the unreadable ${held} record is repaired`, async () => {
      const { home, fresh, worker, folder, again, evidence, saved } = await retiredHome(held, "unreadable");
      expect(readdirSync(folder)).toEqual(expect.arrayContaining([`${worker}.json`, `${worker}.stop.json`]));
      expect(again.stderr).toContain(evidence);
      expect(readFileSync(evidence, "utf8")).toBe("{");
      writeFileSync(evidence, saved);
      expect((await cli(home, ["join", fresh])).exit).toBe(EXIT.ok);
      expect(readdirSync(folder).filter((name) => name.startsWith(worker))).toEqual([]);
      expect((await cli(home, start, {}, hookInput)).stdout).toContain("it is retired");
    });
  }

  it("does not take a remaining position when this session's notice is unreadable", async () => {
    const { home, free } = await retiredHome("bound");
    const folder = join(home, "retirements");
    const [file] = readdirSync(folder);
    writeFileSync(join(folder, file ?? ""), "{");
    const calls = server.seen.length;
    const compact = await cli(home, start, {}, hookInput);
    const tool = await cli(home, ["hook", "tool-use", "--hook-input"], {}, hookInput);
    expect(compact.stdout).not.toContain(free);
    expect(compact.stdout).toContain("retirement notice");
    expect(tool.exit).toBe(2);
    expect(tool.stderr).toContain("retirement notice");
    expect(server.seen.length).toBe(calls);
    const other = await cli(home, start, {}, JSON.stringify({ session_id: "session-b" }));
    expect(other.stdout).toContain(free);
  });

  it("names a position still held alongside retirement, keeping no token or charter in the notice", async () => {
    const { home, folder, worker, free } = await retiredHome("bound");
    const state = JSON.parse(readFileSync(join(folder, `${free}.json`), "utf8"));
    writeFileSync(
      join(folder, `${free}.binding-${state.generation}.json`),
      JSON.stringify({
        format: KEPT_BINDING_FORMAT,
        server: state.server,
        workspace: state.workspace,
        position: free,
        generation: state.generation,
        session: "session-a",
      }),
    );
    const notices = join(home, "retirements");
    const [file] = readdirSync(notices);
    expect(JSON.parse(readFileSync(join(notices, file ?? ""), "utf8"))).toEqual({
      format: 1,
      server: state.server,
      workspace: state.workspace,
      position: worker,
      generation: 1,
      session: "session-a",
      keptAt: NOW,
    });
    const compact = await cli(home, start, {}, hookInput);
    expect(compact.stdout).toContain("it is retired");
    expect(compact.stdout).toContain(`Carry on as position ${free}`);
  });

  it("leaves the retired state and stop if the notice cannot be written", async () => {
    const { home, folder, worker, again } = await retiredHome("told", "blocked");
    expect(again.stderr).toContain("could not be removed");
    expect(readdirSync(folder)).toEqual(expect.arrayContaining([`${worker}.json`, `${worker}.stop.json`]));
    expect((await cli(home, start, {}, hookInput)).stdout).toContain("it is retired");
  });

  for (const match of [false, true]) {
    for (const extra of [0, 1]) {
      it(`sweeps retirement notices at 30 days plus ${extra} ms since ${match ? "matching" : "writing"}`, async () => {
        const { home, fresh } = await retiredHome("told");
        const folder = join(home, "retirements");
        const since = match ? NOW + 1000 : NOW;
        if (match) expect((await cli(home, start, {}, hookInput, since)).stdout).toContain("it is retired");
        expect((await cli(home, ["join", fresh], {}, "", since + month + extra)).exit).toBe(EXIT.ok);
        expect(readdirSync(folder)).toHaveLength(extra === 0 ? 1 : 0);
      });
    }
  }

  // A second invite for the drain's worker role, as a person issues one once the first is spent.
  async function newInvite(world: ReturnType<typeof server.world>): Promise<string> {
    const issued = issuedRoleInviteAnswer.parse(
      resultOf(
        await world.post(
          "issue_role_invite",
          { commandId: "invite-new", topology: "build", team: "payments", role: "worker", uses: 1 },
          { ...ADA, now: NOW },
        ),
      ),
    );
    const workspace = workspaceId("acme");
    const topology = topologyName("build");
    if (!workspace.ok || !topology.ok) throw new Error("A test's names are valid");
    return inviteText({
      server: { base: server.url, workspace: workspace.value },
      topology: topology.value,
      code: new Secret(issued.code),
    }).reveal();
  }

  // A second position of the home told it retired, as an earlier session leaves one: its state and its stop.
  function toldRetiredAs(folder: string, worker: string, other: string): void {
    for (const kind of ["", ".stop"]) {
      const kept = JSON.parse(readFileSync(join(folder, `${worker}${kind}.json`), "utf8"));
      writeFileSync(join(folder, `${other}${kind}.json`), JSON.stringify({ ...kept, position: other }));
    }
  }

  it("finishes a clean-up of states told retired that failed at a join with a new invite, at the next join", async () => {
    const { world, home, worker, free } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    const other = "retired-other";
    toldRetiredAs(folder, worker, other);
    // The clean-up goes in order of name, so the first one's fails and the run goes no further.
    const [first, second] = [worker, other].sort();
    // Folders, not empty, beside the state cannot be taken away as a file can, even as root. A stop taken away with
    // the other files would go before the first of eight that fails in almost any order the folder is listed in.
    const stuck = Array.from({ length: 8 }, (_, index) => join(folder, `${first}.stuck-${index}`));
    for (const each of stuck) mkdirSync(join(each, "inside"), { recursive: true });
    const fresh = await newInvite(world);

    const failed = await cli(home, ["join", fresh]);
    const left = readdirSync(folder);
    for (const each of stuck) rmSync(each, { recursive: true });
    const again = await cli(home, ["join", fresh]);
    const heartbeat = await cli(home, ["heartbeat"]);

    expect(failed.exit).toBe(EXIT.ok);
    expect(failed.stderr).toContain("a retired session's state could not be removed");
    // The stop marks the first for the next run; the second was not reached.
    expect(left).toEqual(
      expect.arrayContaining([`${first}.json`, `${first}.stop.json`, `${second}.json`, `${second}.stop.json`]),
    );
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker) || name.startsWith(other))).toEqual([]);
    expect(heartbeat.exit).toBe(EXIT.ok);
  });

  it("clears no other state told retired at a join whose clean-up of its own retired state failed", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    // Named to come before the failing one in order of name, so that a run going on would reach it first.
    const other = "a-retired-other";
    toldRetiredAs(folder, worker, other);
    const stuck = join(folder, `${worker}.stuck`);
    mkdirSync(join(stuck, "inside"), { recursive: true });

    const failed = await cli(home, ["join", invite]);
    const left = readdirSync(folder);
    rmSync(stuck, { recursive: true });
    const again = await cli(home, ["join", invite]);

    expect(failed.exit).toBe(EXIT.ok);
    expect(failed.stderr).toContain("a retired session's state could not be removed");
    expect(left).toEqual(expect.arrayContaining([`${worker}.json`, `${other}.json`, `${other}.stop.json`]));
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker) || name.startsWith(other))).toEqual([]);
  });

  it("keeps the state a join gives back, though a stop beside it says the position retired", async () => {
    const { home, invite, worker } = await joinedAndDraining();
    const folder = join(home, "sessions", "acme");
    const state = z
      .object({ server: z.string(), workspace: z.string(), position: z.string(), generation: z.int() })
      .parse(JSON.parse(readFileSync(join(folder, `${worker}.json`), "utf8")));
    writeFileSync(
      join(folder, `${worker}.stop.json`),
      JSON.stringify({ format: KEPT_HEARTBEAT_FORMAT, ...state, code: POSITION_RETIRED }),
    );

    // The join tells the stop, as it tells one a heartbeat kept, and leaves what the session reads it from.
    const again = await cli(home, ["join", invite]);

    expect(again.stdout).toContain(`position payments/worker (id ${worker}) is retired`);
    expect(readdirSync(folder)).toEqual(expect.arrayContaining([`${worker}.json`, `${worker}.stop.json`]));
  });

  it("leaves a state another server keeps for the position, which this server's answer says nothing of", async () => {
    const { home, invite, worker } = await joinedAndDraining();
    expect((await asAda(["end-drain", "--position", worker])).exit).toBe(EXIT.ok);
    const file = join(home, "sessions", "acme", `${worker}.json`);
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), server: "http://elsewhere.invalid" }),
    );

    expect((await cli(home, ["join", invite])).exit).toBe(EXIT.ok);

    const kept = readdirSync(join(home, "sessions", "acme"));
    expect(kept).toContain(`${worker}.json`);
    expect(kept).not.toContain(`${worker}.stop.json`);
  });

  it("takes away the retired session's state when the answer to the invite sent afresh was lost, at the next join", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    let reportIns = 0;
    intercept = (path) => {
      if (path !== "/w/acme/v1/report_in") return undefined;
      reportIns += 1;
      // The first is the retired replay; the second, under a new id, is served, and its answer and the
      // client's every retry's are lost, so the run ends without one.
      return reportIns >= 2 ? { kind: "lose" } : undefined;
    };

    const lost = await cli(home, ["join", invite]);
    intercept = undefined;
    const again = await cli(home, ["join", invite]);
    const heartbeat = await cli(home, ["heartbeat"]);

    expect(lost.exit).toBe(EXIT.fault);
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(join(home, "sessions", "acme")).filter((name) => name.startsWith(worker))).toEqual([]);
    expect(heartbeat.exit).toBe(EXIT.ok);
  });

  it("takes away a retired state whose clean-up was cut short after its stop went, at the next join", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    let reportIns = 0;
    intercept = (path) => {
      if (path !== "/w/acme/v1/report_in") return undefined;
      reportIns += 1;
      return reportIns >= 2 ? { kind: "lose" } : undefined;
    };
    expect((await cli(home, ["join", invite])).exit).toBe(EXIT.fault);
    intercept = undefined;
    // A run cut short once the files beside the state had gone, the stop among them, leaves the state alone.
    const folder = join(home, "sessions", "acme");
    for (const name of readdirSync(folder)) {
      if (name.startsWith(`${worker}.`) && name !== `${worker}.json`) rmSync(join(folder, name));
    }

    const again = await cli(home, ["join", invite]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker))).toEqual([]);
  });

  it("finishes a failed clean-up even when the next position retires before the next join", async () => {
    const { world, home, invite, worker, free } = await joinedAndDraining(3);
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    const stuck = join(folder, `${worker}.stuck`);
    mkdirSync(join(stuck, "inside"), { recursive: true });
    const failed = await cli(home, ["join", invite]);
    expect(failed.stderr).toContain("a retired session's state could not be removed");
    expect(failed.stdout).toContain(`(id ${free}): role`);
    // The strict format-1 reader from before #299 discards every id on any unknown field.
    const oldReader = z.strictObject({
      format: z.literal(1),
      commands: z.array(
        z.strictObject({
          server: z.string(),
          workspace: z.string(),
          credential: z.string(),
          commandId: z.string().min(1),
          position: z.string().min(1).exactOptional(),
          afterRetired: z.literal(true).exactOptional(),
          clearsTold: z.literal(true).exactOptional(),
        }),
      ),
    });
    const read = oldReader.parse(JSON.parse(readFileSync(join(home, "report-in.json"), "utf8")));
    expect(read.commands.map((entry) => entry.position)).toEqual([free]);
    const pending = readdirSync(home).filter((name) => name.startsWith("retired-"));
    expect(pending).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(home, pending[0] ?? ""), "utf8"))).toEqual({ format: 1, positions: [worker] });
    // A run interrupted between removing the stop and removing the state.
    rmSync(stuck, { recursive: true });
    rmSync(join(folder, `${worker}.stop.json`));
    const document = {
      topology: "build",
      teams: { payments: { lead: { role: "lead" }, workerc: { role: "worker" } } },
    };
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "remove-second", topology: "build", baseVersion: 2, document },
        { ...ADA, now: NOW },
      ),
    );
    expect((await asAda(["end-drain", "--position", free])).exit).toBe(EXIT.ok);

    const third = await cli(home, ["join", invite]);

    expect([third.exit, third.stderr]).toEqual([EXIT.ok, ""]);
    expect(third.stdout).toContain("payments/workerc");
    expect(readdirSync(home)).not.toContain(pending[0]);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker) || name.startsWith(free))).toEqual([]);
    expect((await cli(home, ["heartbeat"])).exit).toBe(EXIT.ok);
  });

  async function pendingWithoutStop() {
    const { home, invite, worker } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    const stuck = join(folder, `${worker}.stuck`);
    mkdirSync(join(stuck, "inside"), { recursive: true });
    expect((await cli(home, ["join", invite])).stderr).toContain("a retired session's state could not be removed");
    rmSync(stuck, { recursive: true });
    rmSync(join(folder, `${worker}.stop.json`));
    const name = readdirSync(home).find((each) => each.startsWith("retired-"));
    if (!name) throw new Error("Expected a pending list");
    return { home, invite, folder, worker, name };
  }

  it("retries an unreadable retired state after its stop went", async () => {
    const { home, invite, folder, worker, name } = await pendingWithoutStop();
    const file = join(folder, `${worker}.json`);
    const saved = readFileSync(file);
    writeFileSync(file, "{");

    const failed = await cli(home, ["join", invite]);
    writeFileSync(file, saved);
    const pending = readdirSync(home);
    const again = await cli(home, ["join", invite]);

    expect(readdirSync(folder)).not.toContain(`${worker}.json`);
    expect(pending).toContain(name);
    expect(failed.stderr).toContain(file);
    expect(failed.exit).toBe(EXIT.ok);
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(readdirSync(home)).not.toContain(name);
    expect((await cli(home, ["heartbeat"])).exit).toBe(EXIT.ok);
  });

  it("names the unreadable retirement list and keeps the command id for a retry", async () => {
    const { home, invite, name } = await pendingWithoutStop();
    const file = join(home, name);
    const saved = readFileSync(file);
    const commands = readFileSync(join(home, "report-in.json"), "utf8");
    writeFileSync(file, "{");
    const failed = await cli(home, ["join", invite]);
    writeFileSync(file, JSON.stringify({ format: 2, positions: [] }));
    const unknown = await cli(home, ["join", invite]);

    expect(failed.exit).toBe(EXIT.fault);
    expect(failed.stderr).toContain(file);
    expect(failed.stderr).toContain("same invite");
    expect(failed.stderr).toContain("leave report-in.json in place");
    expect([unknown.exit, unknown.stderr]).toEqual([failed.exit, failed.stderr]);
    expect(readFileSync(join(home, "report-in.json"), "utf8")).toBe(commands);
    writeFileSync(file, saved);
    expect((await cli(home, ["join", invite])).exit).toBe(EXIT.ok);
    expect(readdirSync(home)).not.toContain(name);
  });

  it("migrates a clearsTold entry whose named state has lost its stop", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    const stuck = join(folder, `${worker}.stuck`);
    mkdirSync(join(stuck, "inside"), { recursive: true });
    expect((await cli(home, ["join", invite])).stderr).toContain("a retired session's state could not be removed");
    rmSync(stuck, { recursive: true });

    // A previous CLI kept the old position beside the new command id while clearing it.
    const file = join(home, "report-in.json");
    const written = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({
        ...written,
        commands: written.commands.map((entry: Record<string, unknown>) => ({
          ...entry,
          position: worker,
          afterRetired: true,
          clearsTold: true,
        })),
      }),
    );
    for (const name of readdirSync(home)) if (name.startsWith("retired-")) rmSync(join(home, name));
    toldRetiredAs(folder, worker, "other");
    rmSync(join(folder, `${worker}.stop.json`));
    // A bound state is skipped by ordinary cleanup, so only the legacy mark can clear it.
    const state = JSON.parse(readFileSync(join(folder, "other.json"), "utf8"));
    writeFileSync(
      join(folder, `other.binding-${state.generation}.json`),
      JSON.stringify({
        format: KEPT_BINDING_FORMAT,
        server: state.server,
        workspace: state.workspace,
        position: "other",
        generation: state.generation,
        session: "session-a",
      }),
    );

    const again = await cli(home, ["join", invite]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker) || name.startsWith("other."))).toEqual([]);
  });

  it("tries a retired state's clean-up that failed again at the next join", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    // A folder, not empty, beside the state cannot be taken away as a file can, even as root.
    const folder = join(home, "sessions", "acme");
    const stuck = join(folder, `${worker}.stuck`);
    mkdirSync(join(stuck, "inside"), { recursive: true });

    const failed = await cli(home, ["join", invite]);
    const left = readdirSync(folder);
    rmSync(stuck, { recursive: true });
    const again = await cli(home, ["join", invite]);

    expect(failed.exit).toBe(EXIT.ok);
    expect(failed.stderr).toContain("a retired session's state could not be removed");
    expect(left).toContain(`${worker}.json`);
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker))).toEqual([]);
  });

  it("tries a clean-up that failed for an earlier CLI's report-in id again, once the stop is gone too", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    const file = join(home, "report-in.json");
    const written = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({
        ...written,
        commands: written.commands.map(({ position: _, ...entry }: Record<string, unknown>) => entry),
      }),
    );
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    const folder = join(home, "sessions", "acme");
    const stuck = join(folder, `${worker}.stuck`);
    mkdirSync(join(stuck, "inside"), { recursive: true });

    const failed = await cli(home, ["join", invite]);
    // What a run cut short after the stop went would leave: the state alone, which no stop now marks retired.
    rmSync(stuck, { recursive: true });
    rmSync(join(folder, `${worker}.stop.json`), { force: true });
    const again = await cli(home, ["join", invite]);

    expect(failed.stderr).toContain("a retired session's state could not be removed");
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker))).toEqual([]);
  });

  it("clears every retired state for an earlier CLI's report-in id once a clean-up that failed can go on", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    const file = join(home, "report-in.json");
    const written = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({
        ...written,
        commands: written.commands.map(({ position: _, ...entry }: Record<string, unknown>) => entry),
      }),
    );
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
    // A second position of the home told it retired, as an earlier CLI left one: its state and stop.
    const folder = join(home, "sessions", "acme");
    const other = "retired-other";
    for (const kind of ["", ".stop"]) {
      const kept = JSON.parse(readFileSync(join(folder, `${worker}${kind}.json`), "utf8"));
      writeFileSync(join(folder, `${other}${kind}.json`), JSON.stringify({ ...kept, position: other }));
    }
    // The clean-up goes in order of name, so the first one's fails and the run stops there.
    const [first] = [worker, other].sort();
    const stuck = join(folder, `${first}.stuck`);
    mkdirSync(join(stuck, "inside"), { recursive: true });

    const failed = await cli(home, ["join", invite]);
    const left = readdirSync(folder);
    rmSync(stuck, { recursive: true });
    const again = await cli(home, ["join", invite]);
    const heartbeat = await cli(home, ["heartbeat"]);

    expect(failed.stderr).toContain("a retired session's state could not be removed");
    expect(left).toContain(`${worker}.json`);
    expect(left).toContain(`${other}.json`);
    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(folder).filter((name) => name.startsWith(worker) || name.startsWith(other))).toEqual([]);
    expect(heartbeat.exit).toBe(EXIT.ok);
  });

  it("takes away the retired session's state for a home whose report-in id an earlier CLI kept, with no position", async () => {
    const { home, invite, worker, free } = await joinedAndDraining();
    // The file as a CLI before #258 wrote it: the id with no position beside it.
    const file = join(home, "report-in.json");
    const written = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({
        ...written,
        commands: written.commands.map(({ position: _, ...entry }: Record<string, unknown>) => entry),
      }),
    );
    expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);

    const again = await cli(home, ["join", invite]);
    const heartbeat = await cli(home, ["heartbeat"]);

    expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
    expect(again.stdout).toContain(`(id ${free}): role`);
    expect(readdirSync(join(home, "sessions", "acme")).filter((name) => name.startsWith(worker))).toEqual([]);
    expect(heartbeat.exit).toBe(EXIT.ok);
  });
  // The stand-in for an earlier CLI's report-in id clears every state told retired, as the id's own position would be
  // cleared, held or not: such an id kept no position to say which was its own, and a held state it passed over would
  // stay for good, since the stand-in's mark goes once the clean-up ends (#290).
  for (const held of ["bound", "told"] as const) {
    it(`takes away a retired state a session is ${held} to for a home whose report-in id an earlier CLI kept`, async () => {
      const { home, invite, worker, free } = await joinedAndDraining();
      const file = join(home, "report-in.json");
      const written = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(
        file,
        JSON.stringify({
          ...written,
          commands: written.commands.map(({ position: _, ...entry }: Record<string, unknown>) => entry),
        }),
      );
      expect((await cli(home, ["hand-over"])).exit).toBe(EXIT.ok);
      const folder = join(home, "sessions", "acme");
      const state = z
        .object({ server: z.string(), workspace: z.string(), position: z.string(), generation: z.int() })
        .parse(JSON.parse(readFileSync(join(folder, `${worker}.json`), "utf8")));
      const of = { format: KEPT_BINDING_FORMAT, server: state.server, workspace: state.workspace, position: worker };
      writeFileSync(
        held === "bound"
          ? join(folder, `${worker}.binding-${state.generation}.json`)
          : join(folder, `${worker}.binding-told.json`),
        JSON.stringify(
          held === "bound"
            ? { ...of, generation: state.generation, session: "session-a" }
            : { ...of, told: ["session-a"] },
        ),
      );

      const again = await cli(home, ["join", invite]);

      expect([again.exit, again.stderr]).toEqual([EXIT.ok, ""]);
      expect(again.stdout).toContain(`(id ${free}): role`);
      expect(readdirSync(folder)).not.toContain(`${worker}.json`);
      expect(readdirSync(folder)).not.toContain(`${worker}.stop.json`);
    });
  }
});

describe("end-drain", () => {
  it("ends the drain as an owner, says the position is retired, and the session's next call is told to stop", async () => {
    const { worker } = await enrolled();

    const ran = await asAda(["end-drain", "--position", worker.position]);
    const heartbeat = await cli(worker.home, ["heartbeat"]);

    expect(ran).toEqual({
      exit: EXIT.ok,
      stdout: `Ended the drain of position ${worker.position}, which is retired at topology version 2.\n`,
      stderr: "",
    });
    expect(heartbeat.exit).toBe(EXIT.stop);
    expect(heartbeat.stderr).toContain("session_position_retired");
  });

  it("says it in JSON with --json", async () => {
    const { worker } = await enrolled();

    const ran = await asAda(["end-drain", "--position", worker.position, "--json"]);

    expect(ran.exit).toBe(EXIT.ok);
    expect(JSON.parse(ran.stdout)).toEqual({ position: worker.position, retiredIn: 2 });
  });

  it("run again, is refused as retired, which says the drain is over", async () => {
    const { worker } = await enrolled();

    await asAda(["end-drain", "--position", worker.position]);
    const again = await asAda(["end-drain", "--position", worker.position]);

    expect(again.exit).toBe(EXIT.refused);
    expect(again.stderr).toContain("politburo: refused: position_retired\n");
  });

  it("is refused for a person who is no owner of the topology, in a person's words", async () => {
    const { worker } = await enrolled();

    const ran = await asBea(["end-drain", "--position", worker.position]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toBe(`politburo: refused: drain_end_not_owner\n${REFUSAL_SENTENCES.drain_end_not_owner}\n`);
  });

  it("is refused for a position that holds its key", async () => {
    const { lead } = await enrolled();

    const ran = await asAda(["end-drain", "--position", lead.position]);

    expect(ran.exit).toBe(EXIT.refused);
    expect(ran.stderr).toContain("politburo: refused: position_not_draining\n");
  });

  it("is a usage error without a position or one that is no id, which it does not repeat, and calls nothing", async () => {
    const none = await asAda(["end-drain"]);
    const bad = await asAda(["end-drain", "--position", "not an id!"]);

    for (const ran of [none, bad]) {
      expect(ran.exit).toBe(EXIT.usage);
      expect(ran.stderr).toContain("Name the position with --position <key or id>");
      expect(ran.stderr).not.toContain("not an id!");
    }
    expect(server.seen).toEqual([]);
  });

  it("takes a key of 1024 characters to the server and refuses one of 1025 before any call (#374)", async () => {
    const at = await asAda(["end-drain", "--position", `payments/${"w".repeat(1015)}`]);
    expect(at.stderr).not.toContain("1024 characters");
    const seenAt = server.seen.length;
    expect(server.seen.map((seen) => seen.path.split("/").at(-1))).toEqual(["list_positions"]);

    const past = await asAda(["end-drain", "--position", `payments/${"w".repeat(1016)}`]);
    expect([past.exit, past.stderr]).toEqual([
      EXIT.usage,
      "politburo: --position takes a position key of at most 1024 characters.\n",
    ]);
    expect(server.seen.length).toBe(seenAt);
  });
});
