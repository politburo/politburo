import { beforeAll, describe, expect, it } from "vitest";
import { TEAM } from "../../test-support/role-invite/role-invite-world.ts";
import {
  type Applied,
  applied,
  BY_INVITE,
  context,
  type GivenEvent,
  INVITE,
  id,
  invite,
  joined,
  position,
} from "../../test-support/standing-invite/standing-invite-given.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../event/event.ts";
import type { Position, SessionSource } from "../position/position.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { duration, instant } from "../time/time.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { type IssueStandingInviteAs, StandingInvite } from "./standing-invite.ts";
import type { StandingInviteCovers, StandingInviteEvent } from "./standing-invite-events.ts";

// Given an invite, the invites it replaced in turn and how its positions
// stand, when an owner issues another that replaces it, then the issue and
// the revoke of the one it replaces, or the refusal. The decision is pure, so
// the models are folded from events and no harness runs. The role invite
// world's team gives payments' lead `position-1`, its web worker
// `position-2` and its three workers `position-3` to `position-5`; `wider`
// applies a fourth worker, `position-6`, which the team's apply then retires
// or drains.

let given: Applied;
let wider: Applied;
beforeAll(async () => {
  given = await applied();
  wider = await applied({
    ...TEAM,
    teams: { payments: { ...TEAM.teams.payments, worker: { role: "worker", count: 4 } } },
  });
});

const NOW = 50_000;
const DAY = 24 * 3_600_000;
const NEW = made(standingInviteId("standing-2"));
const FIRST = made(standingInviteId("standing-0"));
const BY_FIRST = { kind: "standing_invite", id: FIRST } as const;
const BY_CODE = { kind: "enrolment_code", id: made(enrolmentCodeId("code-1")) } as const;
const ADA = { kind: "person", id: "ada" } as const;
const WORKERS = ["position-3", "position-4", "position-5"].map(id);

function workerCovers(positions = WORKERS, seats = 2): StandingInviteCovers {
  return {
    kind: "role",
    team: made(parseTeamPath("payments")),
    role: made(roleName("worker")),
    positions,
    seats,
    direct: "not_allowed",
  };
}

/** The issue of an invite, as its stream records it first. */
function issue(
  covers: StandingInviteCovers,
  {
    replaces = [],
    topology = "build",
  }: { readonly replaces?: readonly StandingInviteId[]; readonly topology?: string } = {},
): GivenEvent {
  return {
    type: "StandingInviteIssued",
    v: 1,
    assertedBy: ADA,
    occurredAt: made(instant(1_000)),
    recordedAt: made(instant(1_000)),
    payload: {
      topology: made(topologyName(topology)),
      covers,
      expiresAt: made(instant(1_000 + 90 * DAY)),
      issuedBy: ADA,
      replaces,
    },
  };
}

/** A revocation of the invite, by an owner, or by the issue of `replacedBy`. */
function revoke(replacedBy?: StandingInviteId): GivenEvent {
  return {
    type: "StandingInviteRevoked",
    v: 1,
    assertedBy: ADA,
    occurredAt: made(instant(2_000)),
    recordedAt: made(instant(2_000)),
    payload: { revokedBy: ADA, ...(replacedBy === undefined ? {} : { replacedBy }) },
  };
}

/** `standing-0`, which the invite replaced: its stream is its own, and the events given, in order. */
function first(...events: readonly GivenEvent[]): StandingInvite {
  return StandingInvite.fromEvents(
    events.map(
      (event, index): StoredEvent<StandingInviteEvent> => ({
        ...event,
        stream: StandingInvite.stream(FIRST),
        streamVersion: index + 1,
        sequence: index + 1,
        commandId: command(`first-${index + 1}`),
      }),
    ),
  );
}

function asked(overrides: Partial<IssueStandingInviteAs> = {}): IssueStandingInviteAs {
  return {
    commandId: command("replace"),
    invite: NEW,
    topology: made(topologyName("build")),
    covers: { kind: "role", team: made(parseTeamPath("payments")), role: made(roleName("worker")), seats: 2 },
    replaces: INVITE,
    issuedBy: ADA,
    ...overrides,
  };
}

/**
 * The replacement of `old`, which replaced `chain` in turn, its positions as
 * `seats` leave them, all free by default. The command names what the old
 * invite's issue recorded, as the handler reads it first.
 */
function replacing(
  old: StandingInvite,
  {
    chain = [],
    seats,
    overrides = {},
  }: {
    readonly chain?: readonly StandingInvite[];
    readonly seats?: readonly Position[];
    readonly overrides?: Partial<IssueStandingInviteAs>;
  } = {},
) {
  const recorded =
    old.state.status !== "issued"
      ? { chain: [], positions: [] }
      : {
          chain: old.state.replaces,
          positions: old.state.covers.kind === "role" ? old.state.covers.positions : [old.state.covers.position],
        };
  return StandingInvite.fromEvents([]).issue(
    asked({ replacing: recorded, ...overrides }),
    {
      bindings: given.bindings,
      topology: given.topology,
      replaced: {
        invite: old,
        chain,
        positions: seats ?? recorded.positions.map((each) => position(given, each)),
      },
    },
    context(NOW),
  );
}

/** A position held by a session of `by` in generation 1, the invite's chain having joined it if `by` is one of it. */
function bound(at: string, by: SessionSource = BY_INVITE): Position {
  return position(given, at, { kind: "bound", generation: 1, by, at: 1_500 });
}

describe("issuing a replacement", () => {
  it("issues the new invite, naming the one it replaces, and decides nothing on that one's stream", () => {
    expect(replacing(invite(issue(workerCovers())))).toEqual({
      ok: true,
      value: [
        {
          type: "StandingInviteIssued",
          v: 1,
          stream: { kind: "standing-invite", id: "standing-2" },
          assertedBy: ADA,
          occurredAt: NOW,
          commandId: "replace",
          payload: {
            topology: "build",
            covers: workerCovers(),
            expiresAt: NOW + 90 * DAY,
            issuedBy: ADA,
            replaces: ["standing-1"],
          },
        },
      ],
    });
  });

  it("records the whole chain, the invite it replaces first and then each it replaced in turn", () => {
    const result = replacing(invite(issue(workerCovers(), { replaces: [FIRST] })), {
      chain: [first(issue(workerCovers()), revoke(INVITE))],
    });

    expect(result.ok && result.value.map((event) => event.type)).toEqual(["StandingInviteIssued"]);
    expect(result.ok && result.value[0]?.payload).toMatchObject({ replaces: ["standing-1", "standing-0"] });
  });

  it("refuses anyone not an owner before the invite it replaces is judged", () => {
    expect(
      replacing(StandingInvite.fromEvents([]), { overrides: { issuedBy: { kind: "person", id: "mallory" } } }),
    ).toEqual({ ok: false, error: { code: "standing_invite_not_owner", issuer: "mallory" } });
  });

  it("refuses an invite never issued, and another topology's, as one it does not know", () => {
    expect(replacing(StandingInvite.fromEvents([]))).toEqual({
      ok: false,
      error: { code: "standing_invite_unknown", issuer: "ada" },
    });
    expect(replacing(invite(issue(workerCovers(), { topology: "other" })))).toEqual({
      ok: false,
      error: { code: "standing_invite_unknown", issuer: "ada" },
    });
  });

  it("refuses one replaced already before the cover and the lifetime", () => {
    const badly = {
      covers: { kind: "role", team: made(parseTeamPath("payments")), role: made(roleName("worker")), seats: 9 },
      lifetime: made(duration(1)),
    } as const;
    expect(
      replacing(invite(issue(workerCovers()), revoke(made(standingInviteId("standing-9")))), { overrides: badly }),
    ).toEqual({ ok: false, error: { code: "standing_invite_already_replaced", issuer: "ada" } });
  });

  // The owners' ruling on PR #513: an owner who revokes a leaked text first
  // and issues second must not find every seat shut to standing invites.
  it("replaces one its owner revoked, as it would one that expired", () => {
    expect(replacing(invite(issue(workerCovers()), revoke()))).toMatchObject({
      ok: true,
      value: [{ type: "StandingInviteIssued", payload: { replaces: ["standing-1"] } }],
    });
    expect(
      replacing(invite(issue(workerCovers()), revoke()), {
        overrides: { lifetime: made(duration(1)) },
      }),
    ).toMatchObject({ error: { code: "standing_invite_lifetime_out_of_range" } });
  });

  it("judges the cover and the lifetime of what it asks before the places it covers", () => {
    const lead = made(parsePositionKey("payments/lead"));
    expect(
      replacing(invite(issue(workerCovers())), {
        overrides: { covers: { kind: "position", position: lead }, lifetime: made(duration(1)) },
      }),
    ).toMatchObject({ error: { code: "standing_invite_lifetime_out_of_range" } });
  });
});

// The policy that revokes the invite a replacement replaces asks that invite
// to decide its own revoke, in the issue's own transaction.
describe("an invite revoked by its replacement", () => {
  const by = { commandId: command("replace"), topology: made(topologyName("build")), replacedBy: NEW, revokedBy: ADA };

  it("records the replacement, asserted by its issuer", () => {
    expect(invite(issue(workerCovers())).replace(by, context(NOW))).toEqual({
      ok: true,
      value: [
        {
          type: "StandingInviteRevoked",
          v: 1,
          stream: { kind: "standing-invite", id: "standing-1" },
          assertedBy: ADA,
          occurredAt: NOW,
          commandId: "replace",
          payload: { revokedBy: ADA, replacedBy: "standing-2" },
        },
      ],
    });
  });

  it("records the replacement of one its owner revoked, after that revoke", () => {
    expect(invite(issue(workerCovers()), revoke()).replace(by, context(NOW))).toMatchObject({
      ok: true,
      value: [{ type: "StandingInviteRevoked", payload: { revokedBy: ADA, replacedBy: "standing-2" } }],
    });
  });

  it("is refused as the issue would be: never issued or another topology's, replaced already", () => {
    expect(StandingInvite.fromEvents([]).replace(by, context(NOW))).toEqual({
      ok: false,
      error: { code: "standing_invite_unknown" },
    });
    expect(invite(issue(workerCovers(), { topology: "other" })).replace(by, context(NOW))).toEqual({
      ok: false,
      error: { code: "standing_invite_unknown" },
    });
    expect(invite(issue(workerCovers()), revoke(FIRST)).replace(by, context(NOW))).toEqual({
      ok: false,
      error: { code: "standing_invite_already_replaced" },
    });
  });
});

// StandingInviteRevoked stays version 1: its payload tells an owner's revoke,
// with no `replacedBy`, from a replacement's, so the fold takes the one second
// revoke the owners allowed and throws on every other.
describe("a second revoke in the fold", () => {
  const owner = revoke();
  const replaced = revoke(NEW);
  const later = (event: GivenEvent): GivenEvent => ({
    ...event,
    occurredAt: made(instant(3_000)),
    recordedAt: made(instant(3_000)),
  });

  it("takes a replacement after an owner's revoke, and keeps both", () => {
    expect(invite(issue(workerCovers()), owner, later(replaced)).state).toMatchObject({
      revoked: { kind: "replaced", by: "ada", at: 3_000, replacedBy: "standing-2", revoked: { by: "ada", at: 2_000 } },
    });
  });

  it("throws on an owner's revoke after an owner's revoke", () => {
    expect(() => invite(issue(workerCovers()), owner, later(owner))).toThrow(/revoked already/);
  });

  it("throws on an owner's revoke after a replacement", () => {
    expect(() => invite(issue(workerCovers()), replaced, later(owner))).toThrow(/revoked already/);
  });

  it("throws on a replacement after a replacement", () => {
    expect(() => invite(issue(workerCovers()), replaced, later(replaced))).toThrow(/replaced already/);
  });
});

describe("the places a replacement covers", () => {
  const workerOne = made(parsePositionKey("payments/worker-1"));
  const workerTwo = made(parsePositionKey("payments/worker-2"));
  const toPosition = (at: string): StandingInviteCovers => ({
    kind: "position",
    position: id(at),
    direct: "not_allowed",
  });

  it("are the same role of the same team, or the same position", () => {
    expect(
      replacing(invite(issue(toPosition("position-3"))), {
        overrides: { covers: { kind: "position", position: workerOne } },
      }),
    ).toMatchObject({ ok: true });
    expect(
      replacing(invite(issue(workerCovers())), { overrides: { covers: { kind: "position", position: workerOne } } }),
    ).toEqual({ ok: false, error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" } });
    expect(replacing(invite(issue(toPosition("position-3"))))).toEqual({
      ok: false,
      error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" },
    });
    expect(
      replacing(invite(issue(toPosition("position-3"))), {
        overrides: { covers: { kind: "position", position: workerTwo } },
      }),
    ).toEqual({ ok: false, error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" } });
  });

  it("refuse another team's role of the same name, and another role of the same team", () => {
    const web = { ...workerCovers([id("position-2")], 1), team: made(parseTeamPath("payments/web")) };
    expect(replacing(invite(issue(web)))).toEqual({
      ok: false,
      error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" },
    });
    const leads = {
      kind: "role",
      team: made(parseTeamPath("payments")),
      role: made(roleName("lead")),
      direct: "allowed",
    } as const;
    expect(replacing(invite(issue(workerCovers())), { overrides: { covers: leads } })).toEqual({
      ok: false,
      error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" },
    });
  });

  it("are judged even where every position of the one replaced is retired, so none is left to cover", () => {
    const retired = (at: string) => [position(given, at, { kind: "retired" })];
    expect(
      replacing(invite(issue(toPosition("position-3"))), {
        seats: retired("position-3"),
        overrides: { covers: { kind: "position", position: workerTwo } },
      }),
    ).toEqual({ ok: false, error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" } });
    const web = { ...workerCovers([id("position-2")], 1), team: made(parseTeamPath("payments/web")) };
    expect(replacing(invite(issue(web)), { seats: retired("position-2") })).toEqual({
      ok: false,
      error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" },
    });
    const leads = { ...workerCovers([id("position-1")], 1), role: made(roleName("lead")) };
    expect(replacing(invite(issue(leads)), { seats: retired("position-1") })).toEqual({
      ok: false,
      error: { code: "standing_invite_replacement_elsewhere", issuer: "ada" },
    });
  });

  describe("cover every position of the one replaced that is not retired", () => {
    const four = ["position-3", "position-4", "position-5", "position-6"].map(id);
    const old = () => invite(issue(workerCovers(four)));
    const seatsWith = (sixth: Position) => [...WORKERS.map((each) => position(given, each)), sixth];

    it("refusing one that leaves out a position the role still holds", () => {
      expect(replacing(old(), { seats: seatsWith(position(wider, "position-6")) })).toEqual({
        ok: false,
        error: { code: "standing_invite_positions_left_out", issuer: "ada", positions: ["payments/worker-4"] },
      });
    });

    it("taking one that leaves out a position retired since", () => {
      expect(replacing(old(), { seats: seatsWith(position(wider, "position-6", { kind: "retired" })) })).toMatchObject({
        ok: true,
      });
    });

    it("counting a draining position as not retired until its drain's limit, and as retired one past it", () => {
      const draining = (endsBy: number) =>
        position(
          wider,
          "position-6",
          { kind: "bound", generation: 1, by: BY_CODE, at: 500 },
          { kind: "draining", generation: 1, endsBy },
        );
      // A drain is over one millisecond past its limit, as the alarm that expires it reckons.
      expect(replacing(old(), { seats: seatsWith(draining(NOW)) })).toEqual({
        ok: false,
        error: { code: "standing_invite_positions_left_out", issuer: "ada", positions: ["payments/worker-4"] },
      });
      expect(replacing(old(), { seats: seatsWith(draining(NOW - 1)) })).toMatchObject({ ok: true });
    });
  });
});

describe("the seats a replacement's chain holds", () => {
  const seatsAsked = (seats: number) =>
    ({
      covers: { kind: "role", team: made(parseTeamPath("payments")), role: made(roleName("worker")), seats },
    }) as const;

  // `standing-1` joined `position-3` and `position-4`; a session of another credential holds `position-5`.
  const old = () =>
    invite(issue(workerCovers(WORKERS, 3)), joined("position-3", 1, 1_500), joined("position-4", 1, 1_500));
  const seats = () => [bound("position-3"), bound("position-4"), bound("position-5", BY_CODE)];

  it("may be as many as the new invite's seats", () => {
    expect(replacing(old(), { seats: seats(), overrides: seatsAsked(2) })).toMatchObject({ ok: true });
  });

  it("are refused one past them, naming each position held, and the session of another credential is not counted", () => {
    expect(replacing(old(), { seats: seats(), overrides: seatsAsked(1) })).toEqual({
      ok: false,
      error: {
        code: "standing_invite_seats_held",
        issuer: "ada",
        positions: ["payments/worker-1", "payments/worker-2"],
      },
    });
  });

  it("count a session an earlier invite of the chain bound as the chain's own", () => {
    const chained = invite(issue(workerCovers(WORKERS, 3), { replaces: [FIRST] }), joined("position-4", 1, 1_500));
    const earlier = first(issue(workerCovers(WORKERS, 3)), joined("position-3", 1, 1_400), revoke(INVITE));
    expect(
      replacing(chained, {
        chain: [earlier],
        seats: [bound("position-3", BY_FIRST), bound("position-4"), position(given, "position-5")],
        overrides: seatsAsked(1),
      }),
    ).toEqual({
      ok: false,
      error: {
        code: "standing_invite_seats_held",
        issuer: "ada",
        positions: ["payments/worker-1", "payments/worker-2"],
      },
    });
  });
});

describe("a join of a replacement", () => {
  const chained = (...joins: readonly GivenEvent[]) =>
    invite(issue(workerCovers(WORKERS, 3), { replaces: [FIRST] }), ...joins);
  const earlier = (...joins: readonly GivenEvent[]) => first(issue(workerCovers(WORKERS, 3)), ...joins, revoke(INVITE));
  const joining = (
    model: StandingInvite,
    {
      named = [FIRST],
      read = [earlier()],
      seats = WORKERS.map((each) => position(given, each)),
    }: {
      readonly named?: readonly StandingInviteId[];
      readonly read?: readonly StandingInvite[];
      readonly seats?: readonly Position[];
    } = {},
  ) =>
    model.join(
      {
        commandId: command("join"),
        topology: made(topologyName("build")),
        invite: INVITE,
        positions: WORKERS,
        chain: named,
      },
      {
        seats: seats.map((each) => ({ position: each, heard: undefined })),
        chain: read,
        bindings: given.bindings,
        issuer: "signs_in",
        topology: given.topology,
      },
      context(NOW),
    );

  it("takes a free seat when it names and reads the chain its issue recorded", () => {
    expect(joining(chained()).ok).toBe(true);
  });

  it("throws for a command naming another chain than the issue recorded, whatever it reads", () => {
    expect(() => joining(chained(), { named: [] })).toThrow(/another chain/);
    expect(() => joining(chained(), { named: [NEW] })).toThrow(/another chain/);
    expect(() => joining(chained(), { read: [] })).toThrow(/another chain/);
  });

  it("throws for a binding both it and an earlier invite of its chain recorded a join of, which no history gives", () => {
    const seats = [bound("position-3", BY_FIRST), position(given, "position-4"), position(given, "position-5")];
    expect(() =>
      joining(chained(joined("position-3", 1, 1_500)), { read: [earlier(joined("position-3", 1, 1_400))], seats }),
    ).toThrow(/joined by invite standing-1 but bound by another credential/);
  });
});

describe("a replacement that reads other than its command names", () => {
  it("throws for a command that names an invite to replace without reading it, or reads one it names not", () => {
    const old = invite(issue(workerCovers()));
    const { replaces: _replaces, ...unnamed } = asked();
    expect(() =>
      StandingInvite.fromEvents([]).issue(
        asked(),
        { bindings: given.bindings, topology: given.topology },
        context(NOW),
      ),
    ).toThrow(/without reading it/);
    expect(() =>
      StandingInvite.fromEvents([]).issue(
        unnamed,
        { bindings: given.bindings, topology: given.topology, replaced: { invite: old, chain: [], positions: [] } },
        context(NOW),
      ),
    ).toThrow(/without reading it/);
  });

  it("throws for a chain or positions other than the issue of the invite it replaces recorded", () => {
    const old = invite(issue(workerCovers(), { replaces: [FIRST] }));
    const earlier = first(issue(workerCovers()), revoke(INVITE));
    expect(() => replacing(old, { chain: [] })).toThrow(/another chain or other positions/);
    expect(() =>
      replacing(old, { chain: [earlier], overrides: { replacing: { chain: [], positions: WORKERS } } }),
    ).toThrow(/another chain or other positions/);
    expect(() =>
      replacing(old, {
        chain: [earlier],
        overrides: { replacing: { chain: [FIRST], positions: [...WORKERS].reverse() } },
      }),
    ).toThrow(/another chain or other positions/);
    expect(() => replacing(old, { chain: [earlier], seats: [] })).toThrow(/another chain or other positions/);
  });

  it("throws for a chain or positions named for an invite never issued", () => {
    expect(() =>
      replacing(StandingInvite.fromEvents([]), { overrides: { replacing: { chain: [FIRST], positions: [] } } }),
    ).toThrow(/never issued/);
  });
});
