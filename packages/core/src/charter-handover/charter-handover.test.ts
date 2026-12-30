import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  positionCreated,
  topologyApplied,
} from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { command, made, noNewIds } from "../../test-support/topology/topology-world.ts";
import { buildCharter } from "../charter/charter.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import type {
  PositionDrainApplied,
  PositionHandOverDeclared,
  PositionRetired,
  PositionVersionApplied,
  SessionBound,
} from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { TopologyApplied } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { parsePositionKey, parseTeamPath, roleName } from "../topology-document/topology-names.ts";

// Given an applied topology, a position it created and the sessions bound to
// it, when a session fetches its charter, then the answer, the log or the
// refusal. The later version and the position's move to it are given as
// events, so each test makes the version it needs; a re-apply that changes a
// bound session's charter is tested end to end in the CLI's `listen` tests
// (#207).

let world: EnrolmentCodeWorld;
beforeEach(() => {
  world = enrolmentCodeWorld();
});
afterEach(() => world.dispose());

const POSITION = made(positionId("position-1"));
const MEMBERSHIP = { team: made(parseTeamPath("payments")), role: made(roleName("lead")) };

/** The binding of session `generation`, recorded with the position at `charterVersion`. */
function bound(generation: number, charterVersion: number): SessionBound {
  return {
    type: "SessionBound",
    v: 4,
    stream: { kind: "position", id: "position-1" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(1_000 + generation)),
    commandId: command(`report-${generation}`),
    payload: {
      generation,
      boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(`code-${generation}`)) },
      charterVersion,
    },
  };
}

/** Version 2 of `build`, which adds a team of workers the lead may direct, keeping the lead. */
function appliedAgain(): TopologyApplied {
  const first = topologyApplied();
  const document = normaliseTopology({
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } },
  });
  if (!document.ok) throw new Error("The given topology does not normalise");
  return {
    ...first,
    commandId: command("apply-2"),
    payload: {
      ...first.payload,
      version: 2,
      document: document.value,
      grants: grantSet(document.value),
      positions: [
        { key: made(parsePositionKey("payments/lead")), id: POSITION },
        { key: made(parsePositionKey("payments/worker")), id: made(positionId("position-2")) },
      ],
      added: [made(parsePositionKey("payments/worker"))],
      kept: [made(parsePositionKey("payments/lead"))],
      retired: [],
    },
  };
}

/** Version 2 of `build`, which no longer holds the lead's key, `payments/lead`, and lists it as dropped. */
function appliedWithoutLead(): TopologyApplied {
  const first = topologyApplied();
  const document = normaliseTopology({ topology: "build", teams: { payments: { worker: { role: "worker" } } } });
  if (!document.ok) throw new Error("The given topology does not normalise");
  return {
    ...first,
    commandId: command("apply-2"),
    payload: {
      ...first.payload,
      version: 2,
      document: document.value,
      grants: grantSet(document.value),
      positions: [{ key: made(parsePositionKey("payments/worker")), id: made(positionId("position-2")) }],
      added: [made(parsePositionKey("payments/worker"))],
      kept: [],
      retired: [{ key: made(parsePositionKey("payments/lead")), id: POSITION }],
    },
  };
}

function movedTo(topologyVersion: number): PositionVersionApplied {
  return {
    type: "PositionVersionApplied",
    v: 1,
    stream: { kind: "position", id: "position-1" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(2_000)),
    commandId: command("apply-2"),
    payload: { topologyVersion },
  };
}

/** The drain of session `generation`'s position by an apply of `topologyVersion`, which no longer holds its key. */
function drained(topologyVersion: number, generation: number): PositionDrainApplied {
  return {
    type: "PositionDrainApplied",
    v: 2,
    stream: { kind: "position", id: "position-1" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(2_000)),
    commandId: command(`drain-${topologyVersion}`),
    payload: { topologyVersion, generation },
  };
}

/** The end of the drain `drained(topologyVersion, generation)` began, by that session's hand-over. */
function handedOver(topologyVersion: number, generation: number): readonly [PositionHandOverDeclared, PositionRetired] {
  const at = { occurredAt: made(instant(3_000)), commandId: command("hand-over") };
  return [
    {
      type: "PositionHandOverDeclared",
      v: 1,
      stream: { kind: "position", id: "position-1" },
      assertedBy: { kind: "position", id: POSITION },
      ...at,
      payload: { generation },
    },
    {
      type: "PositionRetired",
      v: 1,
      stream: { kind: "position", id: "position-1" },
      assertedBy: { kind: "control_plane" },
      ...at,
      payload: { topologyVersion },
    },
  ];
}

function fetch(generation: number, commandId = "charter", milliseconds = 6_000) {
  return world.fetchCharter({ commandId: command(commandId), position: POSITION, generation }, noNewIds(milliseconds));
}

describe("a session fetching its charter", () => {
  it("is handed the charter of the version its binding recorded while no other has applied, and the log records it", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1));

    const fetched = await fetch(1);

    expect(fetched).toEqual({
      ok: true,
      value: { handoverSequence: 4, version: 1, charters: [buildCharter(topologyApplied().payload, MEMBERSHIP)] },
    });
    const [handedOver, ...rest] = (await world.log()).filter((event) => event.type === "CharterHandedOver");
    expect(rest).toEqual([]);
    expect(handedOver).toMatchObject({
      stream: { kind: "position", id: "position-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: 6_000,
      commandId: "charter",
      payload: { generation: 1, charterVersion: 1 },
    });
  });

  it("is handed the charter of the version its position is at, later than its binding's, and the position records it", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1), appliedAgain(), movedTo(2));

    const fetched = await fetch(1);

    const later = buildCharter(appliedAgain().payload, MEMBERSHIP);
    expect(later.text).not.toEqual(buildCharter(topologyApplied().payload, MEMBERSHIP).text);
    expect(fetched).toEqual({ ok: true, value: { handoverSequence: 6, version: 2, charters: [later] } });
    expect((await world.loadPosition(POSITION)).model.lastCharterVersion()).toBe(2);
  });

  it("is handed the charter of its position's own version while the position drains, not the drain's", async () => {
    await world.given(
      topologyApplied(),
      positionCreated("position-1"),
      bound(1, 1),
      appliedWithoutLead(),
      drained(2, 1),
    );
    const { model: topology } = await world.loadTopology("build");
    expect(topology.state.status === "applied" && topology.state.version).toBe(2);

    const fetched = await fetch(1);

    expect(fetched).toEqual({
      ok: true,
      value: { handoverSequence: 6, version: 1, charters: [buildCharter(topologyApplied().payload, MEMBERSHIP)] },
    });
    expect((await world.loadPosition(POSITION)).model.lastCharterVersion()).toBe(1);
  });

  it("is refused as session_position_retired once the drain ended after its token checked, and the refusal records the session", async () => {
    await world.given(
      topologyApplied(),
      positionCreated("position-1"),
      bound(1, 1),
      appliedWithoutLead(),
      drained(2, 1),
      ...handedOver(2, 1),
    );
    const before = await world.log();

    const fetched = await fetch(1);
    const again = await fetch(1);

    expect(fetched).toEqual({ ok: false, error: { code: "session_position_retired" } });
    expect(again).toEqual(fetched);
    expect(await world.log()).toEqual(before);
  });

  it("is handed the same charter again on a retry after its drain ended, from the position's last version", async () => {
    await world.given(
      topologyApplied(),
      positionCreated("position-1"),
      bound(1, 1),
      appliedWithoutLead(),
      drained(2, 1),
    );
    const first = await fetch(1);
    await world.given(...handedOver(2, 1));

    const again = await fetch(1, "charter", 7_000);

    expect(first).toEqual({
      ok: true,
      value: { handoverSequence: 6, version: 1, charters: [buildCharter(topologyApplied().payload, MEMBERSHIP)] },
    });
    expect(again).toEqual(first);
  });

  it("is refused as charter_session_not_current for a session earlier than the one the drain narrowed, by the rule a bound position answers by", async () => {
    await world.given(
      topologyApplied(),
      positionCreated("position-1"),
      bound(1, 1),
      bound(2, 1),
      appliedWithoutLead(),
      drained(2, 2),
    );
    const before = await world.log();

    const earlier = await fetch(1);
    const narrowed = await fetch(2, "charter-2");

    expect(earlier).toEqual({ ok: false, error: { code: "charter_session_not_current" } });
    expect(narrowed).toEqual({
      ok: true,
      value: { handoverSequence: 7, version: 1, charters: [buildCharter(topologyApplied().payload, MEMBERSHIP)] },
    });
    expect((await world.log()).slice(before.length).map((event) => event.type)).toEqual(["CharterHandedOver"]);
  });

  it("is handed the same charter again on a retry, after a later version applied, and records nothing more", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1));
    const first = await fetch(1);
    await world.given(appliedAgain(), movedTo(2));
    const before = await world.log();

    const again = await fetch(1, "charter", 7_000);

    expect(again).toEqual(first);
    expect(await world.log()).toEqual(before);
  });

  it("is refused as charter_session_not_current for an earlier session, once a later one was bound, and records nothing", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1), bound(2, 1));
    const before = await world.log();

    const fetched = await fetch(1);

    expect(fetched).toEqual({ ok: false, error: { code: "charter_session_not_current" } });
    expect(await world.log()).toEqual(before);
  });

  it("is handed the charter as the latest session, of generation 2", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1), bound(2, 1));

    const fetched = await fetch(2);

    expect(fetched.ok && fetched.value.version).toBe(1);
  });

  it("gives the stored refusal again on a retry, even once the generation asked for would be bound", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1));
    const first = await fetch(2);
    await world.given(bound(2, 1));

    const again = await fetch(2, "charter", 7_000);

    expect(first).toEqual({ ok: false, error: { code: "charter_session_not_current" } });
    expect(again).toEqual(first);
  });

  it("throws when a command id refused for one session comes again from another", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1), bound(2, 1));
    expect(await fetch(1)).toEqual({ ok: false, error: { code: "charter_session_not_current" } });

    await expect(fetch(2)).rejects.toThrow(/handled for another session/);
  });

  it("throws when a command id refused for one position comes again for another of the same generation", async () => {
    const other = made(positionId("position-2"));
    await world.given(
      topologyApplied(),
      positionCreated("position-1"),
      positionCreated("position-2"),
      bound(1, 1),
      bound(2, 1),
      { ...bound(1, 1), stream: { kind: "position", id: other } },
    );
    expect(await fetch(1)).toEqual({ ok: false, error: { code: "charter_session_not_current" } });

    await expect(
      world.fetchCharter({ commandId: command("charter"), position: other, generation: 1 }, noNewIds(7_000)),
    ).rejects.toThrow(/handled for another session/);
  });

  it("stores a refusal with the session it was judged for, and nothing more", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1), bound(2, 1));

    await fetch(1);

    const stored = (await world.everyValue()).filter(
      (value): value is string => typeof value === "string" && value.includes("charter_session_not_current"),
    );
    expect(stored.map((value) => JSON.parse(value))).toEqual([
      { kind: "error", error: { code: "charter_session_not_current", position: "position-1", generation: 1 } },
    ]);
  });

  it("throws when a command id handled for one session comes again from another", async () => {
    await world.given(topologyApplied(), positionCreated("position-1"), bound(1, 1));
    await fetch(1);
    await world.given(bound(2, 1));

    await expect(fetch(2)).rejects.toThrow(/handled for another session/);
  });
});
