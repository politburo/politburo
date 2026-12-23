import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  type ReportedInAnswer,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
} from "./http-operations.ts";

// Given a running workspace at a lead and three builders, with sessions bound
// to the lead and the first two builders and the lead's directive to the
// first builder outstanding, when the owner applies the file with two
// builders through the HTTP boundary, then the third builder is retired in
// the apply's command, and the kept positions, their bindings and their mail
// are as they were; and a key a session was bound to, or that holds mail, is
// still refused, saying which holds it (#247).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const builders = (count: number) => ({
  topology: "build",
  teams: { politburo: { lead: { role: "lead" }, builders: { role: "worker", count } } },
});
const REPORTED_AT = 10_000;
const REAPPLIED_AT = 20_000;

function apply(commandId: string, baseVersion: number, document: object, now = REAPPLIED_AT): Promise<Answer> {
  return world.post("apply_topology", { commandId, topology: "build", baseVersion, document }, { ...ADA, now });
}

async function reportIn(position: string, name: string): Promise<ReportedInAnswer> {
  const issued = await world.post(
    "issue_enrolment_code",
    { commandId: `issue-${name}`, topology: "build", position },
    { ...ADA, now: REPORTED_AT },
  );
  const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
  return reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${name}`, code }, { now: REPORTED_AT })),
  );
}

async function direct(from: PostOptions, position: string, commandId: string): Promise<void> {
  sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        { commandId, topology: "build", to: { kind: "position", position }, kind: "direct", body: "Ship it." },
        { now: REPORTED_AT, ...from },
      ),
    ),
  );
}

const as = (session: ReportedInAnswer): PostOptions => ({
  authorization: `Bearer ${session.token}`,
  now: REAPPLIED_AT + 1_000,
});

type Running = {
  readonly ids: ReadonlyMap<string, string>;
  readonly lead: ReportedInAnswer;
  readonly first: ReportedInAnswer;
  readonly second: ReportedInAnswer;
};

/** Three builders applied, sessions bound to the lead and the first two, and the lead's directive to the first outstanding. */
async function running(): Promise<Running> {
  const applied = appliedTopologyAnswer.parse(resultOf(await apply("apply", 0, builders(3), 5_000)));
  const ids = new Map(applied.positions.map((position) => [position.key, position.id]));
  const id = (key: string) => ids.get(key) ?? "";
  const lead = await reportIn(id("politburo/lead"), "lead");
  const first = await reportIn(id("politburo/builders-1"), "builders-1");
  const second = await reportIn(id("politburo/builders-2"), "builders-2");
  await direct({ authorization: `Bearer ${lead.token}` }, id("politburo/builders-1"), "before");
  return { ids, lead, first, second };
}

function idOf(ids: ReadonlyMap<string, string>, key: string): string {
  const found = ids.get(key);
  if (found === undefined) throw new Error(`No position ${key}`);
  return found;
}

describe("dropping a count over a running workspace, while the key removed is held", () => {
  it("refuses it as a session's while a session was bound to it, storing nothing", async () => {
    const { ids } = await running();
    await reportIn(idOf(ids, "politburo/builders-3"), "builders-3");
    const before = await world.log();

    const answer = await apply("drop", 1, builders(2));

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 409,
      body: {
        error: {
          code: "topology_reapply_not_supported",
          detail: { change: "position_removed", key: "politburo/builders-3", heldBy: "session" },
        },
      },
    });
    expect(await world.log()).toEqual(before);
  });

  it("refuses it as mail's while it holds mail, though no session was ever bound to it", async () => {
    const { ids } = await running();
    await direct(ADA, idOf(ids, "politburo/builders-3"), "to-builders-3");
    const before = await world.log();

    const answer = await apply("drop", 1, builders(2));

    expect(answer.body).toEqual({
      error: {
        code: "topology_reapply_not_supported",
        detail: { change: "position_removed", key: "politburo/builders-3", heldBy: "mail" },
      },
    });
    expect(await world.log()).toEqual(before);
  });
});

// Skipped until #246: the position list cannot yet project a PositionRetired,
// so an apply that retires a position faults. #246 takes the skip away.
describe.skip("dropping a count over a running workspace, while nothing holds the key removed (needs #246)", () => {
  it("retires the third builder in the apply's command, at version 2, keeping the other positions' ids", async () => {
    const { ids } = await running();
    const before = await world.log();
    const bindingsBefore = before.filter((event) => event.stream.kind === "role-bindings");

    const applied = appliedTopologyAnswer.parse(resultOf(await apply("drop", 1, builders(2))));

    expect(applied.version).toBe(2);
    expect(applied.positions).toEqual(
      ["politburo/builders-1", "politburo/builders-2", "politburo/lead"].map((key) => ({ key, id: idOf(ids, key) })),
    );
    const third = idOf(ids, "politburo/builders-3");
    // The apply's command appended every event after those before it.
    const command = (await world.log()).slice(before.length);
    expect(command.map((event) => [event.type, event.stream.id])).toEqual([
      ["TopologyApplied", "build"],
      ...[...ids].filter(([key]) => key !== "politburo/builders-3").map(([, id]) => ["PositionVersionApplied", id]),
      ["PositionRetired", third],
    ]);
    expect(command.at(-1)?.payload).toEqual({ topologyVersion: 2 });
    expect((await world.log()).filter((event) => event.stream.kind === "role-bindings")).toEqual(bindingsBefore);
  });

  it("leaves the kept sessions' tokens accepted and the first builder's mail outstanding", async () => {
    const staffed = await running();
    await apply("drop", 1, builders(2));

    const received = receivedAnswer.parse(
      resultOf(await world.post("receive", { topology: "build", after: 0 }, as(staffed.first))),
    );

    expect(received.notices).toHaveLength(1);
    for (const session of [staffed.lead, staffed.second]) {
      const answer = await world.post("receive", { topology: "build", after: 0 }, as(session));
      expect(answer.status).toBe(200);
    }
  });

  it("gives the key brought back a new id, so the retired position's log and mail are not reached under it", async () => {
    const { ids, lead } = await running();
    await apply("drop", 1, builders(2));
    const third = idOf(ids, "politburo/builders-3");
    const retiredLog = (await world.log()).filter((event) => event.stream.id === third);

    const back = appliedTopologyAnswer.parse(resultOf(await apply("back", 2, builders(3), REAPPLIED_AT + 2_000)));
    const brought = back.positions.find((position) => position.key === "politburo/builders-3");
    if (brought === undefined) throw new Error("The key did not come back");
    await direct({ authorization: `Bearer ${lead.token}` }, brought.id, "to-the-new-third");
    const session = await reportIn(brought.id, "builders-3-again");

    expect(brought.id).not.toBe(third);
    expect([...ids.values()]).not.toContain(brought.id);
    expect((await world.log()).filter((event) => event.stream.id === third)).toEqual(retiredLog);
    expect(retiredLog.map((event) => event.type)).toEqual(["PositionCreated", "PositionRetired"]);
    expect(session.position).toBe(brought.id);
    const received = receivedAnswer.parse(
      resultOf(await world.post("receive", { topology: "build", after: 0 }, as(session))),
    );
    expect(received.notices).toHaveLength(1);
  });
});
