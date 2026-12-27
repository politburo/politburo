import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  listedPositionsAnswer,
  type WorkspacePositionsAnswer,
  workspacePositionsAnswer,
} from "../http-operations/http-operations.ts";
import { CONTACT_GRANULARITY, PRESENCE_WINDOW } from "../last-heard/last-heard.ts";

// Given a workspace with two topologies, a session bound to `payments/lead`,
// a position whose drain ended (`payments/worker`) and, in the second
// topology, a position no session ever held (`desk/scribe`), when the
// deployment's owner asks what a close would stop, then every topology's
// positions are given, each with whether a session is bound and when it was
// last heard from, the drained one left out; a world of its own gives one
// still draining with its drain. Anyone else is answered as a close answers
// them, and nothing is stored (#455, part 3, the lead's ruling of 27 Dec 2026).

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;

const ADA = { person: "ada-credential" } as const;
const OWNER = { person: "owner-credential" } as const;
/** When the owner asks: the world's own time, at which the sessions reported in, so they read present. */
const ASKED_AT = 10_000;
/** A second topology of the same workspace, whose one position no session holds. */
const OPS = { topology: "ops", teams: { desk: { scribe: { role: "worker" } } } };

beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("owner-credential", "olu");
  world.host.identity.ownDeployment("owner-credential");
  ({ lead, worker } = await drainingWorker(world));
  expect(
    (await world.post("hand_over", { commandId: "hand-over" }, { authorization: `Bearer ${worker.token}` })).status,
  ).toBe(200);
  // The drain was given as events outside `handle`, which reach no projector: the list is rebuilt from the log.
  await world.core((core, host, context) =>
    host.storage.transaction((tx) =>
      core.rebuildProjector(tx, { projector: core.positionListProjector, at: context.now }),
    ),
  );
  appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply-ops", topology: "ops", baseVersion: 0, document: OPS },
        ADA,
      ),
    ),
  );
});
afterEach(() => world.dispose());

function ask(options: PostOptions = OWNER, after = 0): Promise<Answer> {
  return world.post("workspace_positions", { after }, { now: ASKED_AT, ...options });
}

async function asked(after = 0): Promise<WorkspacePositionsAnswer> {
  return workspacePositionsAnswer.parse(resultOf(await ask(OWNER, after)));
}

/** Runs `call` and checks it stored nothing: no event and no outcome. */
async function storingNothing(call: () => Promise<Answer>): Promise<Answer> {
  const [log, outcomes] = [await world.log(), await world.outcomeIds()];
  const answer = await call();
  expect(await world.log()).toEqual(log);
  expect(await world.outcomeIds()).toEqual(outcomes);
  return answer;
}

describe("the deployment's owner asks what a close would stop", () => {
  it("is given every topology's positions, bound or not, with when each session was last heard from", async () => {
    const answer = await storingNothing(() => ask());

    expect(answer.status).toBe(200);
    const { positions, more } = workspacePositionsAnswer.parse(resultOf(answer));
    expect(positions).toEqual([
      {
        topology: "build",
        id: lead.position,
        key: "payments/lead",
        team: "payments",
        role: "lead",
        generation: 1,
        lastHeardAt: ASKED_AT,
        present: true,
      },
      { topology: "ops", id: expect.any(String), key: "desk/scribe", team: "desk", role: "worker", present: false },
    ]);
    expect(more).toBe(false);
  });

  it("reads a session as present to the last instant of its window, and not one millisecond past it, keeping when it was heard", async () => {
    const lastPresent = ASKED_AT + PRESENCE_WINDOW + CONTACT_GRANULARITY;
    const leadAt = async (now: number) =>
      workspacePositionsAnswer
        .parse(resultOf(await world.post("workspace_positions", { after: 0 }, { now, ...OWNER })))
        .positions.find((each) => each.id === lead.position);

    expect(await leadAt(lastPresent)).toMatchObject({ lastHeardAt: ASKED_AT, present: true });
    expect(await leadAt(lastPresent + 1)).toMatchObject({ lastHeardAt: ASKED_AT, present: false });
  });

  it("is not given a position whose drain ended, which an owner of its topology is still shown", async () => {
    const owners = listedPositionsAnswer.parse(
      resultOf(
        await world.post(
          "list_positions",
          { topology: "build", after: 0 },
          { ...ADA, now: ASKED_AT, headers: { "politburo-charter": "reads" } },
        ),
      ),
    );

    expect(owners.positions.map((each) => each.id)).toContain(worker.position);
    expect((await asked()).positions.map((each) => each.id)).not.toContain(worker.position);
  });

  it("pages every topology with one cursor, 100 at a time, from the cursor the first page gives", async () => {
    const wide = { topology: "wide", teams: { floor: { hand: { role: "worker", count: 99 } } } };
    await world.post(
      "apply_topology",
      { commandId: "apply-wide", topology: "wide", baseVersion: 0, document: wide },
      ADA,
    );

    const first = await asked();
    const second = await asked(first.next);

    expect(first.positions).toHaveLength(100);
    expect(first.positions.slice(0, 2).map((each) => each.topology)).toEqual(["build", "ops"]);
    expect(first.more).toBe(true);
    expect(second.positions.map((each) => [each.topology, each.key])).toEqual([["wide", "floor/hand-99"]]);
    expect(second.more).toBe(false);
    expect(await asked(second.next)).toEqual({ positions: [], next: second.next, more: false });
  });

  it("gives exactly 100 positions in one page with no more", async () => {
    const wide = { topology: "wide", teams: { floor: { hand: { role: "worker", count: 98 } } } };
    await world.post(
      "apply_topology",
      { commandId: "apply-wide", topology: "wide", baseVersion: 0, document: wide },
      ADA,
    );

    const page = await asked();

    expect(page.positions).toHaveLength(100);
    expect(page.more).toBe(false);
  });

  it("takes the largest cursor a number holds exactly, giving an empty page", async () => {
    expect(await asked(Number.MAX_SAFE_INTEGER)).toEqual({ positions: [], next: Number.MAX_SAFE_INTEGER, more: false });
  });

  it.each([
    ["a cursor of -1", -1],
    ["a cursor past the largest a number holds exactly", Number.MAX_SAFE_INTEGER + 1],
    ["a cursor that is not whole", 1.5],
  ])("refuses %s as request_invalid, storing nothing", async (_, after) => {
    const answer = await storingNothing(() => ask(OWNER, after));

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 400,
      body: { error: { code: "request_invalid", path: ["after"] } },
    });
  });
});

describe("a position still draining", () => {
  /** A world of its own whose worker is still draining, with `drainEndsBy` as its limit or none. */
  async function stillDraining(drainEndsBy?: number) {
    const draining = httpWorld();
    try {
      draining.host.identity.signIn("ada-credential", "ada");
      draining.host.identity.signIn("owner-credential", "olu");
      draining.host.identity.ownDeployment("owner-credential");
      const { worker: still } = await drainingWorker(draining, {
        workerSessions: 1,
        ...(drainEndsBy === undefined ? {} : { drainEndsBy }),
      });
      await draining.core((core, host, context) =>
        host.storage.transaction((tx) =>
          core.rebuildProjector(tx, { projector: core.positionListProjector, at: context.now }),
        ),
      );
      const page = workspacePositionsAnswer.parse(
        resultOf(await draining.post("workspace_positions", { after: 0 }, { now: ASKED_AT, ...OWNER })),
      );
      return {
        still: page.positions.find((each) => each.id === still.position),
        others: page.positions.filter((each) => each.id !== still.position),
      };
    } finally {
      draining.dispose();
    }
  }

  it("is given with when its drain began and its limit, since a close stops its session too", async () => {
    const { still, others } = await stillDraining(50_000);

    expect(still).toMatchObject({ drainingSince: 10_000, drainEndsBy: 50_000, generation: 1 });
    for (const other of others) expect(other).not.toHaveProperty("drainingSince");
  });

  it("is given with when its drain began and no limit where its drain has none", async () => {
    const { still } = await stillDraining();

    expect(still).toMatchObject({ drainingSince: 10_000, generation: 1 });
    expect(still).not.toHaveProperty("drainEndsBy");
  });
});

describe("anyone else", () => {
  it.each([
    ["an owner of the topologies the host does not say owns the deployment", ADA],
    ["a session's token", () => ({ authorization: `Bearer ${lead.token}` })],
  ] as const)("is refused as a close refuses them, for %s, storing nothing", async (_, from) => {
    const options = typeof from === "function" ? from() : from;

    const answer = await storingNothing(() => ask(options));

    expect({ status: answer.status, body: answer.body }).toEqual({
      status: 403,
      body: { error: { code: "caller_not_allowed" } },
    });
  });
});
