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
  PositionCreated,
  PositionDrainApplied,
  PositionVersionApplied,
  SessionBound,
} from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { TopologyApplied } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { parsePositionKey, parseTeamPath, roleName } from "../topology-document/topology-names.ts";

// Given an applied topology, positions bound to sessions and later versions
// that carried them on, when a session makes contact, then whether it is told
// its charter changed. The later versions and each
// position's move to them are given as events, so each test makes the versions
// it needs; a re-apply that changes a bound session's charter is tested end
// to end in the CLI's `listen` tests (#207).

let world: EnrolmentCodeWorld;
beforeEach(() => {
  world = enrolmentCodeWorld();
});
afterEach(() => world.dispose());

/** The lead in `payments`, which every version holds. */
const LEAD = "position-1";
/** The lead in `ops`, a team no grant of the payments lead reaches. */
const OPS = "position-3";

const IDS: Readonly<Record<string, string>> = {
  "payments/lead": LEAD,
  "payments/worker": "position-2",
  "ops/lead": OPS,
};

type Teams = Readonly<Record<string, Readonly<Record<string, { readonly role: string }>>>>;

/** Only a lead in `payments`: version 1's document, and the one an undo returns to. */
const LEAD_ONLY: Teams = { payments: { lead: { role: "lead" } } };
/** A worker the payments lead may direct, which changes the lead's charter. */
const WITH_WORKER: Teams = { payments: { lead: { role: "lead" }, worker: { role: "worker" } } };
/** A team of its own beside `payments`, which adds positions and changes no payments charter. */
const WITH_OPS: Teams = { payments: { lead: { role: "lead" } }, ops: { lead: { role: "lead" } } };

/**
 * Version `version` of `build`, holding `teams`, keeping every key of `before`
 * it holds and retiring the rest, with the top level's send limits `limits`.
 */
function appliedAt(
  version: number,
  teams: Teams,
  before: Teams,
  limits: Readonly<Record<string, number | "none">> = {},
): TopologyApplied {
  const document = normaliseTopology({
    topology: "build",
    teams,
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
  });
  if (!document.ok) throw new Error("The given topology does not normalise");
  const keys = document.value.positions.map((position) => position.key);
  const earlier = new Set(normaliseKeys(before));
  const first = topologyApplied();
  return {
    ...first,
    commandId: command(`apply-${version}`),
    occurredAt: made(instant(500 * version)),
    payload: {
      ...first.payload,
      version,
      document: document.value,
      grants: grantSet(document.value),
      positions: keys.map((key) => ({ key, id: made(positionId(IDS[key] ?? key.replace("/", "-"))) })),
      added: keys.filter((key) => !earlier.has(key)),
      kept: keys.filter((key) => earlier.has(key)),
      retired: normaliseKeys(before)
        .filter((key) => !keys.some((each) => each === key))
        .map((key) => ({ key: made(parsePositionKey(key)), id: made(positionId(IDS[key] ?? key.replace("/", "-"))) })),
    },
  };
}

function normaliseKeys(teams: Teams): readonly string[] {
  const document = normaliseTopology({ topology: "build", teams });
  if (!document.ok) throw new Error("The given topology does not normalise");
  return document.value.positions.map((position) => position.key);
}

/** The first apply, holding `teams`. */
function firstApplied(teams: Teams): TopologyApplied {
  return appliedAt(1, teams, {});
}

/** The PositionCreated version 1 recorded for the ops lead. */
function opsCreated(): PositionCreated {
  const lead = positionCreated(OPS);
  return {
    ...lead,
    payload: {
      ...lead.payload,
      key: made(parsePositionKey("ops/lead")),
      team: made(parseTeamPath("ops")),
      role: made(roleName("lead")),
    },
  };
}

/** The binding of session `generation` to `position`, recorded with the position at `charterVersion`. */
function bound(position: string, generation: number, charterVersion: number): SessionBound {
  return {
    type: "SessionBound",
    v: 4,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(1_000 + generation)),
    commandId: command(`report-${position}-${generation}`),
    payload: {
      generation,
      boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(`code-${position}-${generation}`)) },
      charterVersion,
    },
  };
}

function movedTo(position: string, topologyVersion: number): PositionVersionApplied {
  return {
    type: "PositionVersionApplied",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500 * topologyVersion)),
    commandId: command(`apply-${topologyVersion}`),
    payload: { topologyVersion },
  };
}

/** The drain of session `generation`'s position by an apply of `topologyVersion`, which no longer holds its key. */
function drained(position: string, topologyVersion: number, generation: number): PositionDrainApplied {
  return {
    type: "PositionDrainApplied",
    v: 2,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500 * topologyVersion)),
    commandId: command(`apply-${topologyVersion}`),
    payload: { topologyVersion, generation },
  };
}

function told(position: string, generation = 1): Promise<boolean> {
  return world.charterChanged({ position: made(positionId(position)), generation });
}

/** The charter text the payments lead would be given at a version holding `teams`, built at version 1. */
function leadText(teams: Teams): string {
  const { payload } = firstApplied(teams);
  return buildCharter(payload, { team: made(parseTeamPath("payments")), role: made(roleName("lead")) }).text;
}

describe("a session told its charter changed", () => {
  it("is not told while its position is at the version whose charter it was given", async () => {
    await world.given(firstApplied(LEAD_ONLY), positionCreated(LEAD), bound(LEAD, 1, 1));

    expect(await told(LEAD)).toBe(false);
  });

  it("is told once its position is at a version whose charter says other words", async () => {
    expect(leadText(WITH_WORKER)).not.toEqual(leadText(LEAD_ONLY));
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
      movedTo(LEAD, 2),
    );

    expect(await told(LEAD)).toBe(true);
  });

  it("is not told while the version applied has not yet reached its position", async () => {
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
    );

    expect(await told(LEAD)).toBe(false);
  });

  it("is not told once the version moved under words that did not change, as an add-only apply moves it", async () => {
    expect(leadText(WITH_OPS)).toEqual(leadText(LEAD_ONLY));
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, WITH_OPS, LEAD_ONLY),
      movedTo(LEAD, 2),
    );

    expect(await told(LEAD)).toBe(false);
  });

  it("is not told once an apply changed only the send limits, which no charter names (#381, step 3)", async () => {
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, LEAD_ONLY, LEAD_ONLY, { pair_per_hour: 5, mail_not_taken: "none" }),
      movedTo(LEAD, 2),
    );

    expect(await told(LEAD)).toBe(false);
  });

  it("is told of a change and not of its undo: words changed and changed back tell no one", async () => {
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
      movedTo(LEAD, 2),
    );
    expect(await told(LEAD)).toBe(true);

    await world.given(appliedAt(3, LEAD_ONLY, WITH_WORKER), movedTo(LEAD, 3));

    expect(await told(LEAD)).toBe(false);
  });

  it("is still told while its position drains, judged at the version the position last held", async () => {
    // The fold reads only the drain's version number, so no third version needs to apply for the position to drain.
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
      movedTo(LEAD, 2),
      drained(LEAD, 3, 1),
    );

    expect(await told(LEAD)).toBe(true);
  });

  it("is not told again once it has fetched the new charter", async () => {
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
      movedTo(LEAD, 2),
    );
    expect(await told(LEAD)).toBe(true);

    const fetched = await world.fetchCharter(
      { commandId: command("charter"), position: made(positionId(LEAD)), generation: 1 },
      noNewIds(6_000),
    );

    expect(fetched.ok && fetched.value.version).toBe(2);
    expect(await told(LEAD)).toBe(false);
  });

  it("is told when an undo comes after it fetched the changed charter, since the words it holds changed again", async () => {
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
      movedTo(LEAD, 2),
    );
    await world.fetchCharter(
      { commandId: command("charter"), position: made(positionId(LEAD)), generation: 1 },
      noNewIds(6_000),
    );

    await world.given(appliedAt(3, LEAD_ONLY, WITH_WORKER), movedTo(LEAD, 3));

    expect(await told(LEAD)).toBe(true);
  });

  it("tells only the session whose charter changed, of two positions carried to the same version", async () => {
    const both: Teams = { ...LEAD_ONLY, ...{ ops: { lead: { role: "lead" } } } };
    const changed: Teams = { ...WITH_WORKER, ops: { lead: { role: "lead" } } };
    await world.given(
      firstApplied(both),
      positionCreated(LEAD),
      opsCreated(),
      bound(LEAD, 1, 1),
      bound(OPS, 1, 1),
      appliedAt(2, changed, both),
      movedTo(LEAD, 2),
      movedTo(OPS, 2),
    );

    expect([await told(LEAD), await told(OPS)]).toEqual([true, false]);
  });

  it("tells only the session now bound, never an earlier one of its position", async () => {
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      bound(LEAD, 1, 1),
      bound(LEAD, 2, 1),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
      movedTo(LEAD, 2),
    );

    expect([await told(LEAD, 1), await told(LEAD, 2), await told(LEAD, 3)]).toEqual([false, true, false]);
  });

  it("tells no session of a position never bound", async () => {
    await world.given(
      firstApplied(LEAD_ONLY),
      positionCreated(LEAD),
      appliedAt(2, WITH_WORKER, LEAD_ONLY),
      movedTo(LEAD, 2),
    );

    expect(await told(LEAD)).toBe(false);
  });
});
