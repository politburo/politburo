import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Applied,
  applied,
  at,
  BY_INVITE,
  context,
  type GivenEvent,
  heard,
  INVITE,
  id,
  invite,
  joined,
  type PositionStep,
  position,
} from "../../test-support/standing-invite/standing-invite-given.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { PersonSignIn } from "../identity/identity.ts";
import { PRESENCE_WINDOW, presenceEnds } from "../last-heard/last-heard.ts";
import type { Position } from "../position/position.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  type JoinStandingInvite,
  joinStandingInviteRefusal,
  StandingInvite,
  type StandingSeat,
} from "./standing-invite.ts";
import type { StandingInviteCovers, StandingJoinHarness } from "./standing-invite-events.ts";

// Given an invite's events, its seats' histories and their last contacts,
// when a session joins at a time, then the position it takes, or why none.
// The seats are payments' three workers, `position-3` to `position-5`, in
// the topology's order; the lead, `position-1`, holds a `direct` grant.

let given: Applied;
beforeAll(async () => {
  given = await applied();
});

const BUILD = made(topologyName("build"));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = 10 * HOUR;
/** A contact this long before `NOW` is past the presence window. */
const SILENT = PRESENCE_WINDOW + 2 * MINUTE;
const SEATS = ["position-3", "position-4", "position-5"] as const;

const CLAUDE: StandingJoinHarness = { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-a" };
const OTHER: StandingJoinHarness = { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-b" };
const BY_HAND: StandingJoinHarness = { variable: "POLITBURO_HARNESS_ID", id: "conversation-a" };

const BY_CODE = { kind: "enrolment_code", id: made(enrolmentCodeId("code-1")) } as const;

/** The workers' cover, with `seats` of the three positions. */
function workers(seats = 3): StandingInviteCovers {
  return {
    kind: "role",
    team: made(parseTeamPath("payments")),
    role: made(roleName("worker")),
    positions: SEATS.map(id),
    seats,
    direct: "not_allowed",
  };
}

function covering(covers: StandingInviteCovers = workers(), expiresAt = NOW + HOUR): GivenEvent {
  return {
    type: "StandingInviteIssued",
    v: 1,
    assertedBy: { kind: "person", id: "ada" },
    occurredAt: at(5_000),
    recordedAt: at(5_000),
    payload: {
      topology: made(topologyName("build")),
      covers,
      expiresAt: at(expiresAt),
      issuedBy: { kind: "person", id: "ada" },
      replaces: [],
    },
  };
}

const REVOKED: GivenEvent = {
  type: "StandingInviteRevoked",
  v: 1,
  assertedBy: { kind: "person", id: "ada" },
  occurredAt: at(6_000),
  recordedAt: at(6_000),
  payload: { revokedBy: { kind: "person", id: "ada" } },
};

type Seats = Readonly<
  Record<
    (typeof SEATS)[number],
    { readonly steps?: readonly PositionStep[]; readonly heardAt?: number; readonly heardGeneration?: number }
  >
>;

const ALL_FREE: Seats = { "position-3": {}, "position-4": {}, "position-5": {} };

function seats(given_: Seats): readonly StandingSeat[] {
  return SEATS.map((each) => {
    const { steps = [], heardAt, heardGeneration } = given_[each];
    const model = position(given, each, ...steps);
    const generation = heardGeneration ?? (model.state.status === "bound" ? model.state.session.generation : 1);
    return { position: model, heard: heardAt === undefined ? undefined : heard(each, generation, heardAt) };
  });
}

function joining(
  model: StandingInvite,
  seated: Seats,
  {
    harness,
    kept,
    now = NOW,
    issuer = "signs_in",
    bindings = given.bindings,
    topology = BUILD,
  }: {
    readonly topology?: JoinStandingInvite["topology"];
    readonly harness?: StandingJoinHarness;
    readonly kept?: JoinStandingInvite["kept"];
    readonly now?: number;
    readonly issuer?: PersonSignIn;
    readonly bindings?: RoleBindings;
  } = {},
) {
  const covers = model.state.status === "issued" ? model.state.covers : undefined;
  const positions = covers === undefined ? [] : covers.kind === "position" ? [covers.position] : covers.positions;
  return model.join(
    {
      commandId: command("join"),
      topology,
      invite: INVITE,
      positions,
      chain: [],
      ...(harness === undefined ? {} : { harness }),
      ...(kept === undefined ? {} : { kept }),
    },
    { seats: seats(seated), chain: [], bindings, issuer, topology: given.topology },
    context(now),
  );
}

/** A seat this invite bound in generation `generation` at `boundAt`, last heard at `heardAt` if given. */
function ours(generation: number, boundAt: number, heardAt?: number) {
  return {
    steps: [{ kind: "bound", generation, by: BY_INVITE, at: boundAt }] as const,
    ...(heardAt === undefined ? {} : { heardAt }),
  };
}

/** The position a successful join took, and the generation it binds. */
function took(result: ReturnType<typeof joining>) {
  if (!result.ok) throw new Error(`Expected a join, got ${result.error.code}`);
  const [event] = result.value;
  if (event === undefined || event.type !== "StandingInviteRedeemed") throw new Error("Expected one join");
  return event.payload;
}

describe("a join refused before any seat is read", () => {
  it("is invalid for an invite never issued, and throws if positions are named for one", () => {
    const never = StandingInvite.fromEvents([]);
    expect(joining(never, ALL_FREE)).toEqual({
      ok: false,
      error: { code: "standing_invite_invalid", invite: "standing-1" },
    });
    expect(() =>
      never.join(
        { commandId: command("join"), topology: BUILD, invite: INVITE, positions: [id("position-3")], chain: [] },
        { seats: [], chain: [], bindings: given.bindings, issuer: "signs_in", topology: given.topology },
        context(NOW),
      ),
    ).toThrow(/never issued/);
  });

  it("throws when the positions named are not the ones the issue recorded", () => {
    const model = invite(covering());
    expect(() =>
      model.join(
        {
          commandId: command("join"),
          topology: BUILD,
          invite: INVITE,
          positions: [id("position-3"), id("position-5"), id("position-4")],
          chain: [],
        },
        { seats: seats(ALL_FREE), chain: [], bindings: given.bindings, issuer: "signs_in", topology: given.topology },
        context(NOW),
      ),
    ).toThrow(/other positions/);
  });

  it("is revoked once revoked, before expiry and the issuer", () => {
    expect(joining(invite(covering(), REVOKED), ALL_FREE, { now: NOW + 2 * HOUR, issuer: "removed" })).toEqual({
      ok: false,
      error: { code: "standing_invite_revoked", invite: "standing-1" },
    });
  });

  it("is expired at the expiry instant and admits a millisecond before it", () => {
    const model = invite(covering());
    expect(joining(model, ALL_FREE, { now: NOW + HOUR })).toEqual({
      ok: false,
      error: { code: "standing_invite_expired", invite: "standing-1" },
    });
    expect(joining(model, ALL_FREE, { now: NOW + HOUR - 1 }).ok).toBe(true);
  });

  it("is expired before the issuer is judged", () => {
    expect(joining(invite(covering()), ALL_FREE, { now: NOW + HOUR, issuer: "removed" })).toMatchObject({
      error: { code: "standing_invite_expired" },
    });
  });

  it("says the issuer is gone when they cannot sign in, or own the topology no longer", () => {
    const model = invite(covering());
    for (const issuer of ["removed", "never_held"] as const) {
      expect(joining(model, ALL_FREE, { issuer })).toEqual({
        ok: false,
        error: { code: "standing_invite_issuer_gone", invite: "standing-1" },
      });
    }
    expect(joining(model, ALL_FREE, { bindings: RoleBindings.fromEvents([]) })).toMatchObject({
      error: { code: "standing_invite_issuer_gone" },
    });
  });

  it("says the issuer is gone before it says the invite is outdated", () => {
    const retired = { steps: [{ kind: "retired" }] } as const;
    const gone: Seats = { "position-3": retired, "position-4": retired, "position-5": retired };
    expect(joining(invite(covering()), gone, { issuer: "removed" })).toMatchObject({
      error: { code: "standing_invite_issuer_gone" },
    });
    expect(joining(invite(covering()), gone)).toEqual({
      ok: false,
      error: { code: "standing_invite_outdated", invite: "standing-1" },
    });
  });
});

describe("the seat a join takes", () => {
  it("is the first free position, at generation 1, with the harness and nothing replaced", () => {
    expect(joining(invite(covering()), ALL_FREE, { harness: CLAUDE })).toEqual({
      ok: true,
      value: [
        {
          type: "StandingInviteRedeemed",
          v: 1,
          stream: { kind: "standing-invite", id: "standing-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: NOW,
          commandId: "join",
          payload: { position: "position-3", generation: 1, harness: CLAUDE },
        },
      ],
    });
    expect(took(joining(invite(covering()), ALL_FREE))).toEqual({ position: "position-3", generation: 1 });
  });

  it("passes over a position another credential holds, silent or not, and a draining or retired one", () => {
    const byCode = { steps: [{ kind: "bound", generation: 1, by: BY_CODE, at: 1_000 }] } as const;
    expect(
      took(
        joining(invite(covering(), joined("position-4", 1, 1_000)), {
          "position-3": byCode,
          "position-4": {
            steps: [
              { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
              { kind: "draining", generation: 1 },
            ],
          },
          "position-5": {},
        }),
      ).position,
    ).toBe("position-5");
    expect(
      joining(invite(covering(), joined("position-5", 1, 1_000)), {
        "position-3": byCode,
        "position-4": { steps: [{ kind: "retired" }] },
        "position-5": {
          steps: [
            { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
            { kind: "draining", generation: 1 },
          ],
        },
      }),
    ).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", reason: "chain_draining" },
    });
  });

  it("throws for a generation this invite joined that another credential bound, which no history gives", () => {
    const model = invite(covering(), joined("position-3", 1, 1_000));
    const byCode = { steps: [{ kind: "bound", generation: 1, by: BY_CODE, at: 1_000 }] } as const;
    expect(() => joining(model, { ...ALL_FREE, "position-3": byCode })).toThrow(/bound by another credential/);
  });

  it("throws for a session bound by this invite that no join of it recorded, which no history gives", () => {
    const bound = { steps: [{ kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 }] } as const;
    expect(() => joining(invite(covering()), { ...ALL_FREE, "position-3": bound })).toThrow(/recorded no join of it/);
  });

  it("throws for a contact of another position read for a seat, which the reads never pair", () => {
    const bound = { steps: [{ kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 }] } as const;
    const model = invite(covering(), joined("position-3", 1, 1_000));
    const [third, ...rest] = seats({ ...ALL_FREE, "position-3": bound });
    if (third === undefined) throw new Error("Three seats");
    const crossed = [{ ...third, heard: heard("position-4", 1, NOW - 1_000) }, ...rest];
    expect(() =>
      model.join(
        { commandId: command("join"), topology: BUILD, invite: INVITE, positions: SEATS.map(id), chain: [] },
        { seats: crossed, chain: [], bindings: given.bindings, issuer: "signs_in", topology: given.topology },
        context(NOW),
      ),
    ).toThrow(/A contact of position position-4 was read for the seat of position position-3/);
  });

  it("passes over a session another standing invite bound", () => {
    const other = { kind: "standing_invite", id: made(standingInviteId("standing-2")) } as const;
    const byOther = { steps: [{ kind: "bound", generation: 1, by: other, at: 1_000 }] } as const;
    expect(
      joining(invite(covering()), { "position-3": byOther, "position-4": byOther, "position-5": byOther }),
    ).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", reason: "held_by_another_credential" },
    });
  });

  it("takes back its own harness's silent seat before a free one, and records what it replaced", () => {
    const model = invite(covering(), joined("position-4", 1, 1_000, CLAUDE));
    const payload = took(
      joining(model, { ...ALL_FREE, "position-4": ours(1, 1_000, NOW - SILENT) }, { harness: CLAUDE }),
    );
    expect(payload).toEqual({
      position: "position-4",
      generation: 2,
      harness: CLAUDE,
      replaced: { generation: 1, lastHeardAt: NOW - SILENT },
    });
  });

  it("takes a free seat over its own harness's seat while that seat is present", () => {
    const model = invite(covering(), joined("position-4", 1, 1_000, CLAUDE));
    const present = ours(1, 1_000, NOW - SILENT + 2 * MINUTE);
    expect(took(joining(model, { ...ALL_FREE, "position-4": present }, { harness: CLAUDE })).position).toBe(
      "position-3",
    );
  });

  it("finds its own seat only by the same id from the same variable", () => {
    const model = invite(covering(), joined("position-4", 1, 1_000, CLAUDE));
    const silent = { ...ALL_FREE, "position-4": ours(1, 1_000, NOW - SILENT) };
    for (const harness of [OTHER, BY_HAND, undefined]) {
      expect(took(joining(model, silent, harness === undefined ? {} : { harness })).position).toBe("position-3");
    }
  });

  it("takes the one heard from last when its harness has two silent seats", () => {
    const model = invite(covering(), joined("position-3", 1, 1_000, CLAUDE), joined("position-5", 1, 2_000, CLAUDE));
    const result = joining(
      model,
      {
        "position-3": ours(1, 1_000, NOW - SILENT - MINUTE),
        "position-4": {},
        "position-5": ours(1, 2_000, NOW - SILENT),
      },
      { harness: CLAUDE },
    );
    expect(took(result).position).toBe("position-5");
  });

  it("takes the seat silent longest once no position is free, whatever harness bound it", () => {
    const model = invite(
      covering(),
      joined("position-3", 1, 1_000, OTHER),
      joined("position-4", 1, 1_000),
      joined("position-5", 1, 1_000, CLAUDE),
    );
    const result = joining(model, {
      "position-3": ours(1, 1_000, NOW - SILENT),
      "position-4": ours(1, 1_000, NOW - SILENT - MINUTE),
      "position-5": ours(1, 1_000, NOW - 1_000),
    });
    expect(took(result)).toEqual({
      position: "position-4",
      generation: 2,
      replaced: { generation: 1, lastHeardAt: NOW - SILENT - MINUTE },
    });
  });

  it("counts a binding as heard from when it was made until its first contact, and a contact of an older generation not at all, recording no contact for it", () => {
    const model = invite(covering(), joined("position-3", 2, NOW - 1_000), joined("position-4", 1, 1_000));
    const result = joining(model, {
      // Bound a second ago, last heard long ago by its earlier session: present.
      "position-3": {
        steps: [
          { kind: "bound", generation: 1, by: BY_CODE, at: 500 },
          { kind: "bound", generation: 2, by: BY_INVITE, at: NOW - 1_000 },
        ],
        heardAt: 1_000,
        heardGeneration: 1,
      },
      // Bound long ago and never heard from: silent since its binding.
      "position-4": ours(1, 1_000),
      "position-5": { steps: [{ kind: "retired" }] },
    });
    expect(took(result)).toEqual({
      position: "position-4",
      generation: 2,
      // Never heard from, so the join records no contact for it.
      replaced: { generation: 1 },
    });
  });

  it("refuses with the first whole minute at which its earliest session falls silent, when every seat is present", () => {
    const heardAt = NOW - 90_500;
    const model = invite(
      covering(),
      joined("position-3", 1, 1_000),
      joined("position-4", 1, 1_000),
      joined("position-5", 1, 1_000),
    );
    const result = joining(model, {
      "position-3": ours(1, 1_000, NOW - 1_000),
      "position-4": ours(1, 1_000, heardAt),
      "position-5": ours(1, 1_000, NOW - 2_000),
    });
    const ends = presenceEnds(at(heardAt));
    const retryAt = Math.ceil(ends / MINUTE) * MINUTE;
    expect(result).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", retryAt },
    });
    // A join tried at that minute finds the seat silent.
    expect(
      took(
        joining(
          model,
          {
            "position-3": ours(1, 1_000, NOW - 1_000),
            "position-4": ours(1, 1_000, heardAt),
            "position-5": ours(1, 1_000, NOW - 2_000),
          },
          { now: retryAt },
        ),
      ).position,
    ).toBe("position-4");
  });

  it("finds a seat silent from the first instant past its presence, and present the instant before", () => {
    const model = invite(covering(), joined("position-3", 1, 1_000));
    const others = {
      "position-4": { steps: [{ kind: "retired" }] },
      "position-5": { steps: [{ kind: "retired" }] },
    } as const;
    const heardAt = NOW - HOUR;
    const ends = presenceEnds(at(heardAt));
    const seated = { ...others, "position-3": ours(1, 1_000, heardAt) };
    expect(joining(model, seated, { now: ends - 1 })).toMatchObject({ error: { code: "standing_invite_no_position" } });
    expect(took(joining(model, seated, { now: ends })).position).toBe("position-3");
  });
});

describe("the invite's seats, a role cover's limit", () => {
  const present = (heardAt = NOW - 1_000) => ours(1, 1_000, heardAt);

  it("takes a free position while the invite's sessions hold fewer than its seats, and none at the limit", () => {
    const model = invite(covering(workers(2)), joined("position-3", 1, 1_000));
    expect(took(joining(model, { ...ALL_FREE, "position-3": present() })).position).toBe("position-4");
    const full = invite(covering(workers(2)), joined("position-3", 1, 1_000), joined("position-4", 1, 1_000));
    const result = joining(full, { ...ALL_FREE, "position-3": present(NOW - 2_000), "position-4": present() });
    expect(result).toEqual({
      ok: false,
      error: {
        code: "standing_invite_no_position",
        invite: "standing-1",
        retryAt: Math.ceil(presenceEnds(at(NOW - 2_000)) / MINUTE) * MINUTE,
      },
    });
  });

  it("takes back a silent seat of its own at the limit, before a free position", () => {
    const full = invite(covering(workers(2)), joined("position-3", 1, 1_000), joined("position-4", 1, 1_000, CLAUDE));
    const seated = { ...ALL_FREE, "position-3": present(), "position-4": ours(1, 1_000, NOW - SILENT) };
    expect(took(joining(full, seated))).toEqual({
      position: "position-4",
      generation: 2,
      replaced: { generation: 1, lastHeardAt: NOW - SILENT },
    });
    expect(took(joining(full, seated, { harness: OTHER })).position).toBe("position-4");
  });

  it("counts a draining position of its own against the seats, and not another credential's", () => {
    const draining = {
      steps: [
        { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
        { kind: "draining", generation: 1 },
      ],
    } as const;
    const model = invite(covering(workers(1)), joined("position-3", 1, 1_000));
    expect(joining(model, { ...ALL_FREE, "position-3": draining })).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", reason: "chain_draining" },
    });
    const byCode = {
      steps: [
        { kind: "bound", generation: 1, by: BY_CODE, at: 1_000 },
        { kind: "draining", generation: 1 },
      ],
    } as const;
    expect(took(joining(invite(covering(workers(1))), { ...ALL_FREE, "position-3": byCode })).position).toBe(
      "position-4",
    );
  });

  it("gives a draining seat's drain expiry as the minute while a free position waits for the seat, and none for a drain with no limit", () => {
    const endsBy = NOW + 20 * MINUTE + 1;
    const draining = (limit?: number) =>
      ({
        steps: [
          { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
          { kind: "draining", generation: 1, ...(limit === undefined ? {} : { endsBy: limit }) },
        ],
      }) as const;
    const model = invite(covering(workers(1)), joined("position-3", 1, 1_000));

    expect(joining(model, { ...ALL_FREE, "position-3": draining(endsBy) })).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", retryAt: NOW + 21 * MINUTE },
    });
    expect(joining(model, { ...ALL_FREE, "position-3": draining() })).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", reason: "chain_draining" },
    });
  });

  it("gives no drain expiry as the minute where no free position waits, since the drain's end retires its position", () => {
    const byCode = { steps: [{ kind: "bound", generation: 1, by: BY_CODE, at: 1_000 }] } as const;
    const draining = {
      steps: [
        { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
        { kind: "draining", generation: 1, endsBy: NOW + 20 * MINUTE },
      ],
    } as const;
    const model = invite(covering(workers(1)), joined("position-3", 1, 1_000));
    expect(joining(model, { "position-3": draining, "position-4": byCode, "position-5": byCode })).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", reason: "chain_draining" },
    });
    // A present seat still gives its minute, the drain's expiry aside.
    const heardAt = NOW - 90_500;
    const two = invite(covering(workers(2)), joined("position-3", 1, 1_000), joined("position-4", 1, 1_000));
    expect(
      joining(two, { "position-3": draining, "position-4": ours(1, 1_000, heardAt), "position-5": byCode }),
    ).toEqual({
      ok: false,
      error: {
        code: "standing_invite_no_position",
        invite: "standing-1",
        retryAt: Math.ceil(presenceEnds(at(heardAt)) / MINUTE) * MINUTE,
      },
    });
  });

  it("gives the earlier of a present seat's silence and a draining seat's expiry while a free position waits", () => {
    const two = invite(covering(workers(2)), joined("position-3", 1, 1_000), joined("position-4", 1, 1_000));
    const drainingBy = (endsBy: number) =>
      ({
        steps: [
          { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
          { kind: "draining", generation: 1, endsBy },
        ],
      }) as const;
    const heardAt = NOW - 1_000;
    const silentAt = Math.ceil(presenceEnds(at(heardAt)) / MINUTE) * MINUTE;
    const seated = (endsBy: number) => ({
      "position-3": drainingBy(endsBy),
      "position-4": ours(1, 1_000, heardAt),
      "position-5": {},
    });
    expect(joining(two, seated(NOW + 1))).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", retryAt: NOW + MINUTE },
    });
    expect(joining(two, seated(silentAt + MINUTE))).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", retryAt: silentAt },
    });
  });

  it("gives no minute from a draining seat's contact, since a draining seat is never taken", () => {
    const heardDraining = {
      steps: [
        { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
        { kind: "draining", generation: 1 },
      ],
      heardAt: NOW - 1_000,
    } as const;
    const model = invite(covering(workers(1)), joined("position-3", 1, 1_000));
    expect(joining(model, { ...ALL_FREE, "position-3": heardDraining })).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", reason: "chain_draining" },
    });
  });

  it("treats a drain as over once its limit has passed, before its alarm retires the position, and as holding the seat at its limit", () => {
    const drainingBy = (endsBy: number) =>
      ({
        steps: [
          { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
          { kind: "draining", generation: 1, endsBy },
        ],
      }) as const;
    const model = invite(covering(workers(1)), joined("position-3", 1, 1_000));
    // The limit is the last instant the drain may run, as the alarm and the
    // session's own calls reckon it, so the seat is free only after it.
    expect(took(joining(model, { ...ALL_FREE, "position-3": drainingBy(NOW - 1) })).position).toBe("position-4");
    expect(joining(model, { ...ALL_FREE, "position-3": drainingBy(NOW) })).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", retryAt: NOW + MINUTE },
    });
    // A limit on a whole minute frees the seat a millisecond later, so the next minute.
    expect(joining(model, { ...ALL_FREE, "position-3": drainingBy(NOW + MINUTE) })).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", retryAt: NOW + 2 * MINUTE },
    });
    // A position past its drain's limit is as good as retired.
    const retired = { steps: [{ kind: "retired" }] } as const;
    expect(
      joining(model, { "position-3": drainingBy(NOW - 1), "position-4": retired, "position-5": retired }),
    ).toMatchObject({ error: { code: "standing_invite_outdated" } });
  });

  it("gives no minute at or past the invite's own expiry, saying it expires first, and the minute just before it", () => {
    const heardAt = NOW - 90_500;
    const retryAt = Math.ceil(presenceEnds(at(heardAt)) / MINUTE) * MINUTE;
    const expiringAt = (expiresAt: number) => invite(covering(workers(1), expiresAt), joined("position-3", 1, 1_000));
    const seated = { ...ALL_FREE, "position-3": ours(1, 1_000, heardAt) };
    expect(joining(expiringAt(retryAt), seated)).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", reason: "invite_expires_first" },
    });
    expect(joining(expiringAt(retryAt + 1), seated)).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", invite: "standing-1", retryAt },
    });
  });

  it("stores a refusal for want of a seat with its minute or its reason, and reopens neither without one", () => {
    const stored = (error: object) => joinStandingInviteRefusal.safeParse(JSON.parse(JSON.stringify(error)));
    const byMinute = { code: "standing_invite_no_position", invite: "standing-1", retryAt: NOW + MINUTE };
    const byReason = { code: "standing_invite_no_position", invite: "standing-1", reason: "chain_draining" };
    expect(stored(byMinute)).toEqual({ success: true, data: byMinute });
    expect(stored(byReason)).toEqual({ success: true, data: byReason });
    expect(stored({ code: "standing_invite_no_position", invite: "standing-1" }).success).toBe(false);
    expect(stored({ ...byReason, reason: "silent" }).success).toBe(false);
  });

  it("throws when the seats read are fewer or more than the positions the issue recorded", () => {
    const model = invite(covering());
    const read = (count: number) => () =>
      model.join(
        {
          commandId: command("join"),
          topology: BUILD,
          invite: INVITE,
          positions: [id("position-3"), id("position-4"), id("position-5")],
          chain: [],
        },
        {
          seats: seats(ALL_FREE).concat(seats(ALL_FREE)).slice(0, count),
          chain: [],
          bindings: given.bindings,
          issuer: "signs_in",
          topology: given.topology,
        },
        context(NOW),
      );
    expect(read(2)).toThrow("other positions than invite standing-1 recorded");
    expect(read(4)).toThrow("other positions than invite standing-1 recorded");
    expect(read(3)).not.toThrow();
  });

  it("holds an invite to one position to that one seat", () => {
    const model = invite(covering({ kind: "position", position: id("position-3"), direct: "not_allowed" }));
    const one = (seated: Seats[(typeof SEATS)[number]]) =>
      model.join(
        { commandId: command("join"), topology: BUILD, invite: INVITE, positions: [id("position-3")], chain: [] },
        {
          seats: seats({ ...ALL_FREE, "position-3": seated }).slice(0, 1),
          chain: [],
          bindings: given.bindings,
          issuer: "signs_in",
          topology: given.topology,
        },
        context(NOW),
      );
    expect(one({})).toMatchObject({ ok: true, value: [{ payload: { position: "position-3", generation: 1 } }] });
  });
});

describe("a join whose session is kept", () => {
  const model = invite(covering(), joined("position-4", 1, 1_000, CLAUDE));
  const seated = { ...ALL_FREE, "position-4": ours(1, 1_000, NOW - 1_000) };

  it("binds nothing when the kept session is this invite's current one of the same harness", () => {
    expect(joining(model, seated, { harness: CLAUDE, kept: { position: id("position-4"), generation: 1 } })).toEqual({
      ok: false,
      error: { code: "standing_invite_already_joined", invite: "standing-1", position: "position-4", generation: 1 },
    });
  });

  it("says so whether that session is present or silent", () => {
    const silent = { ...ALL_FREE, "position-4": ours(1, 1_000, NOW - SILENT) };
    expect(
      joining(model, silent, { harness: CLAUDE, kept: { position: id("position-4"), generation: 1 } }),
    ).toMatchObject({
      error: { code: "standing_invite_already_joined" },
    });
  });

  it("is a new join once the kept generation is no longer the position's, or another harness gave the join", () => {
    expect(
      took(joining(model, seated, { harness: CLAUDE, kept: { position: id("position-4"), generation: 2 } })).position,
    ).toBe("position-3");
    expect(
      took(joining(model, seated, { harness: OTHER, kept: { position: id("position-4"), generation: 1 } })).position,
    ).toBe("position-3");
    expect(took(joining(model, seated, { kept: { position: id("position-4"), generation: 1 } })).position).toBe(
      "position-3",
    );
  });

  it("is a new join when the kept session names another position, though a seat of its generation is this invite's", () => {
    expect(
      took(joining(model, seated, { harness: CLAUDE, kept: { position: id("position-3"), generation: 1 } })).position,
    ).toBe("position-3");
  });

  it("answers a kept session that is draining with its own seat, so it learns of its drain, never with a second seat", () => {
    const draining = {
      steps: [
        { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
        { kind: "draining", generation: 1, endsBy: NOW + HOUR },
      ],
    } as const;
    const two = invite(covering(workers(2)), joined("position-4", 1, 1_000, CLAUDE));
    const kept = { position: id("position-4"), generation: 1 };
    expect(joining(two, { ...ALL_FREE, "position-4": draining }, { harness: CLAUDE, kept })).toEqual({
      ok: false,
      error: { code: "standing_invite_already_joined", invite: "standing-1", position: "position-4", generation: 1 },
    });
    // Another harness's join is a new one, which the draining seat counts against.
    expect(took(joining(two, { ...ALL_FREE, "position-4": draining }, { harness: OTHER, kept })).position).toBe(
      "position-3",
    );
  });

  it("is refused as revoked or expired first: a credential that admits nobody tells nothing", () => {
    const kept = { position: id("position-4"), generation: 1 };
    expect(
      joining(invite(covering(), joined("position-4", 1, 1_000, CLAUDE), REVOKED), seated, { harness: CLAUDE, kept }),
    ).toMatchObject({
      error: { code: "standing_invite_revoked" },
    });
    expect(joining(model, seated, { harness: CLAUDE, kept, now: NOW + HOUR })).toMatchObject({
      error: { code: "standing_invite_expired" },
    });
  });
});

describe("a join that names another topology", () => {
  it("is refused as an invite it does not know, before anything else is judged", () => {
    const other = made(topologyName("other"));
    expect(joining(invite(covering()), ALL_FREE, { topology: other })).toEqual({
      ok: false,
      error: { code: "standing_invite_invalid", invite: "standing-1" },
    });
    expect(joining(invite(covering(), REVOKED), ALL_FREE, { topology: other })).toMatchObject({
      error: { code: "standing_invite_invalid" },
    });
  });
});

describe("a seat heard from in a generation later than its own", () => {
  it("throws, since a session is heard from only once it is bound", () => {
    const seated = { ...ALL_FREE, "position-4": { ...ours(1, 1_000, NOW - 1_000), heardGeneration: 2 } };
    expect(() => joining(invite(covering(), joined("position-4", 1, 1_000)), seated)).toThrow(/generation/);
  });
});

describe("a join for a position whose role may direct", () => {
  function lead(direct: "allowed" | "not_allowed") {
    return invite(covering({ kind: "position", position: id("position-1"), direct }));
  }

  function joiningLead(model: StandingInvite) {
    return model.join(
      { commandId: command("join"), topology: BUILD, invite: INVITE, positions: [id("position-1")], chain: [] },
      {
        seats: [{ position: position(given, "position-1"), heard: undefined }],
        chain: [],
        bindings: given.bindings,
        issuer: "signs_in",
        topology: given.topology,
      },
      context(NOW),
    );
  }

  it("is refused without the owner's word, as an invite issued before the role could direct would be", () => {
    expect(joiningLead(lead("not_allowed"))).toEqual({
      ok: false,
      error: { code: "standing_invite_direct_not_allowed", invite: "standing-1" },
    });
  });

  it("takes the position with the owner's word", () => {
    expect(joiningLead(lead("allowed"))).toMatchObject({
      ok: true,
      value: [{ payload: { position: "position-1", generation: 1 } }],
    });
  });
});

describe("a retry of a join", () => {
  const payload = { position: id("position-3"), generation: 1 } as const;
  // Each generation before `generation` was bound by an enrolment code.
  const bound = (by = BY_INVITE, generation = 1): Position =>
    position(
      given,
      "position-3",
      ...Array.from(
        { length: generation },
        (_, index): PositionStep => ({
          kind: "bound",
          generation: index + 1,
          by: index + 1 === generation ? by : BY_CODE,
          at: 1_000,
        }),
      ),
    );

  it("stands while the position's session is the one the join bound, by this invite", () => {
    expect(
      invite(covering(), joined("position-3", 1, 1_000)).retryStands(
        { topology: BUILD, joined: payload, position: bound() },
        context(NOW),
      ),
    ).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("has lapsed once another generation holds the position or another credential bound it", () => {
    const model = invite(covering(), joined("position-3", 1, 1_000));
    const lapsed = { ok: false, error: { code: "standing_invite_join_lapsed", invite: "standing-1" } };
    expect(
      model.retryStands({ topology: BUILD, joined: payload, position: bound(BY_INVITE, 2) }, context(NOW)),
    ).toEqual(lapsed);
    expect(model.retryStands({ topology: BUILD, joined: payload, position: bound(BY_CODE) }, context(NOW))).toEqual(
      lapsed,
    );
  });

  it("stands while the session it bound drains, to its drain's limit, so the session learns of its drain", () => {
    const model = invite(covering(), joined("position-3", 1, 1_000));
    const draining = (endsBy?: number) =>
      position(
        given,
        "position-3",
        { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
        { kind: "draining", generation: 1, ...(endsBy === undefined ? {} : { endsBy }) },
      );
    const lapsed = { ok: false, error: { code: "standing_invite_join_lapsed", invite: "standing-1" } };
    expect(model.retryStands({ topology: BUILD, joined: payload, position: draining() }, context(NOW))).toEqual({
      ok: true,
      value: undefined,
    });
    // The drain's end is due one millisecond after its limit: until then the seat is still the join's.
    expect(model.retryStands({ topology: BUILD, joined: payload, position: draining(NOW) }, context(NOW))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(model.retryStands({ topology: BUILD, joined: payload, position: draining(NOW - 1) }, context(NOW))).toEqual(
      lapsed,
    );
    // A draining generation that is not the join's has lapsed as a bound one would.
    const other = position(
      given,
      "position-3",
      { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
      { kind: "bound", generation: 2, by: BY_INVITE, at: 2_000 },
      { kind: "draining", generation: 2 },
    );
    expect(model.retryStands({ topology: BUILD, joined: payload, position: other }, context(NOW))).toEqual(lapsed);
  });

  it("has lapsed once another standing invite bound the generation the join bound", () => {
    const other = { kind: "standing_invite", id: made(standingInviteId("standing-2")) } as const;
    expect(
      invite(covering(), joined("position-3", 1, 1_000)).retryStands(
        { topology: BUILD, joined: payload, position: bound(other) },
        context(NOW),
      ),
    ).toEqual({ ok: false, error: { code: "standing_invite_join_lapsed", invite: "standing-1" } });
  });

  it("is refused as invalid when it names another topology than the invite's, before it is judged revoked", () => {
    const other = made(topologyName("other"));
    for (const model of [
      invite(covering(), joined("position-3", 1, 1_000)),
      invite(covering(), joined("position-3", 1, 1_000), REVOKED),
    ]) {
      expect(model.retryStands({ topology: other, joined: payload, position: bound() }, context(NOW))).toEqual({
        ok: false,
        error: { code: "standing_invite_invalid", invite: "standing-1" },
      });
    }
  });

  it("is refused as revoked, then as expired, before the position is looked at", () => {
    expect(
      invite(covering(), joined("position-3", 1, 1_000), REVOKED).retryStands(
        { topology: BUILD, joined: payload, position: bound() },
        context(NOW + HOUR),
      ),
    ).toMatchObject({
      error: { code: "standing_invite_revoked" },
    });
    expect(
      invite(covering(), joined("position-3", 1, 1_000)).retryStands(
        { topology: BUILD, joined: payload, position: bound() },
        context(NOW + HOUR),
      ),
    ).toMatchObject({
      error: { code: "standing_invite_expired" },
    });
  });
});

describe("a join for a role that directs only in another team", () => {
  // `chief` may direct the team above it, so in payments, the root, it
  // directs nobody, and in payments/web it directs payments.
  const CHIEFS = {
    topology: "build",
    roles: { chief: { grants: [{ may: "direct", over: "parent" }] } },
    teams: { payments: { chief: { role: "chief" }, teams: { web: { deputy: { role: "chief" } } } } },
  };
  let chiefs: Applied;
  beforeAll(async () => {
    chiefs = await applied(CHIEFS);
  });

  function joiningChief(team: string) {
    const created = [...chiefs.created.values()].find((event) => event.payload.team === team);
    if (created === undefined) throw new Error(`No chief in ${team}`);
    const chief = id(created.stream.id);
    return invite(covering({ kind: "position", position: chief, direct: "not_allowed" })).join(
      { commandId: command("join"), topology: BUILD, invite: INVITE, positions: [chief], chain: [] },
      {
        seats: [{ position: position(chiefs, created.stream.id), heard: undefined }],
        chain: [],
        bindings: chiefs.bindings,
        issuer: "signs_in",
        topology: chiefs.topology,
      },
      context(NOW),
    );
  }

  it("takes the position without the owner's word where the role directs nobody, judged by its own team's grants", () => {
    expect(joiningChief("payments")).toMatchObject({ ok: true });
    expect(joiningChief("payments/web")).toEqual({
      ok: false,
      error: { code: "standing_invite_direct_not_allowed", invite: "standing-1" },
    });
  });
});

// One seat's state, as the properties generate it.
// A drain is "draining" with no limit, "drainingDue" with one still to come or
// at now, and "drainingOver" with one past.
type Kind = "free" | "byCode" | "draining" | "drainingDue" | "drainingOver" | "retired" | "oursPresent" | "oursSilent";

const seatKind = fc.constantFrom<Kind>(
  "free",
  "byCode",
  "draining",
  "drainingDue",
  "drainingOver",
  "retired",
  "oursPresent",
  "oursSilent",
);
const seatHarness = fc.constantFrom<StandingJoinHarness | undefined>(CLAUDE, OTHER, BY_HAND, undefined);
// Minutes of silence past the presence window, so two silent seats can tie or
// differ; for a drain, minutes from now to its limit, or past it.
const silence = fc.integer({ min: 0, max: 5 });

const world = fc.record({
  kinds: fc.tuple(seatKind, seatKind, seatKind),
  harnesses: fc.tuple(seatHarness, seatHarness, seatHarness),
  silences: fc.tuple(silence, silence, silence),
  harness: seatHarness,
  seats: fc.integer({ min: 1, max: 3 }),
});

type World = typeof world extends fc.Arbitrary<infer T> ? T : never;

function built({ kinds, harnesses, silences, seats }: World): {
  readonly model: StandingInvite;
  readonly events: readonly GivenEvent[];
  readonly seated: Seats;
  readonly heardAt: readonly (number | undefined)[];
} {
  const joins: GivenEvent[] = [];
  const heardAt: (number | undefined)[] = [];
  const [third, fourth, fifth] = SEATS.map((each, index): Seats[(typeof SEATS)[number]] => {
    const kind = kinds[index];
    const harness = harnesses[index];
    switch (kind) {
      case "free":
      case "retired":
        heardAt.push(undefined);
        return kind === "free" ? {} : { steps: [{ kind: "retired" }] };
      case "byCode":
        heardAt.push(undefined);
        return { steps: [{ kind: "bound", generation: 1, by: BY_CODE, at: 1_000 }] };
      case "draining":
      case "drainingDue":
      case "drainingOver": {
        joins.push(joined(each, 1, 1_000, harness));
        heardAt.push(undefined);
        const minutes = (silences[index] ?? 0) * MINUTE;
        const limit = kind === "draining" ? {} : { endsBy: kind === "drainingDue" ? NOW + minutes : NOW - 1 - minutes };
        return {
          steps: [
            { kind: "bound", generation: 1, by: BY_INVITE, at: 1_000 },
            { kind: "draining", generation: 1, ...limit },
          ],
        };
      }
      case "oursPresent":
      case "oursSilent": {
        joins.push(joined(each, 1, 1_000, harness));
        const when =
          kind === "oursPresent"
            ? NOW - 1_000 - (silences[index] ?? 0)
            : NOW - SILENT - (silences[index] ?? 0) * MINUTE;
        heardAt.push(when);
        return ours(1, 1_000, when);
      }
      case undefined:
        throw new Error("Three kinds for three seats");
      default:
        return unreachable(kind);
    }
  });
  if (third === undefined || fourth === undefined || fifth === undefined) throw new Error("Three seats");
  return {
    model: invite(covering(workers(seats)), ...joins),
    events: [covering(workers(seats)), ...joins],
    seated: { "position-3": third, "position-4": fourth, "position-5": fifth },
    heardAt,
  };
}

describe("the join's rules, over every mix of seats", () => {
  it("binds only what the fold takes back: the join it decided, after the joins before it", () => {
    fc.assert(
      fc.property(world, (w) => {
        const { model, seated, events } = built(w);
        const result = joining(model, seated, w.harness === undefined ? {} : { harness: w.harness });
        if (!result.ok) return;
        const [decided] = result.value;
        if (decided === undefined || decided.type !== "StandingInviteRedeemed") throw new Error("Expected one join");
        const next = invite(...events, {
          type: decided.type,
          v: decided.v,
          assertedBy: decided.assertedBy,
          occurredAt: decided.occurredAt,
          recordedAt: decided.occurredAt,
          payload: decided.payload,
        });
        const joins = (invited: StandingInvite) => (invited.state.status === "issued" ? invited.state.lastJoins : {});
        expect(joins(next)).toEqual({
          ...joins(model),
          [decided.payload.position]: { ...decided.payload, at: decided.occurredAt },
        });
      }),
    );
  });

  it("never takes a present, held, draining or retired seat", () => {
    fc.assert(
      fc.property(world, (w) => {
        const { model, seated } = built(w);
        const result = joining(model, seated, w.harness === undefined ? {} : { harness: w.harness });
        if (!result.ok) return;
        const index = SEATS.findIndex((each) => each === took(result).position);
        expect(["free", "oursSilent"]).toContain(w.kinds[index]);
      }),
    );
  });

  it("takes the joining harness's silent seat heard from last, else the first free below the seats, else the seat silent longest", () => {
    fc.assert(
      fc.property(world, (w) => {
        const { model, seated, heardAt } = built(w);
        const result = joining(model, seated, w.harness === undefined ? {} : { harness: w.harness });
        const indices = [0, 1, 2];
        const silent = indices.filter((index) => w.kinds[index] === "oursSilent");
        const sameHarness = (a: StandingJoinHarness | undefined) =>
          a !== undefined && w.harness !== undefined && a.variable === w.harness.variable && a.id === w.harness.id;
        const own = silent.filter((index) => sameHarness(w.harnesses[index]));
        const latest = (list: readonly number[]) =>
          list.reduce((best, index) => ((heardAt[index] ?? 0) > (heardAt[best] ?? 0) ? index : best));
        const oldest = (list: readonly number[]) =>
          list.reduce((best, index) => ((heardAt[index] ?? 0) < (heardAt[best] ?? 0) ? index : best));
        const held = w.kinds.filter(
          (kind) => kind === "oursPresent" || kind === "oursSilent" || kind === "draining" || kind === "drainingDue",
        ).length;
        const free = held < w.seats ? indices.find((index) => w.kinds[index] === "free") : undefined;
        const expected =
          own.length > 0 ? latest(own) : free !== undefined ? free : silent.length > 0 ? oldest(silent) : undefined;
        if (w.kinds.every((kind) => kind === "retired" || kind === "drainingOver")) {
          expect(result).toMatchObject({ error: { code: "standing_invite_outdated" } });
        } else if (expected === undefined) {
          expect(result).toMatchObject({ error: { code: "standing_invite_no_position" } });
        } else {
          expect(took(result).position).toBe(SEATS[expected]);
        }
      }),
    );
  });

  it("gives a time to retry exactly when a session of this invite is present, or a drain ends while a free position waits", () => {
    fc.assert(
      fc.property(world, (w) => {
        const { model, seated, heardAt } = built(w);
        const result = joining(model, seated);
        if (result.ok || result.error.code !== "standing_invite_no_position") return;
        const indices = [0, 1, 2];
        const freeWaits = w.kinds.includes("free");
        // The instants a seat comes free: a present session's silence, and
        // the millisecond after a drain's limit while a free position waits.
        const frees = indices.flatMap((index) => {
          if (w.kinds[index] === "oursPresent") return [presenceEnds(at(heardAt[index] ?? 0))];
          if (freeWaits && w.kinds[index] === "drainingDue") return [NOW + (w.silences[index] ?? 0) * MINUTE + 1];
          return [];
        });
        if (frees.length === 0) {
          const draining = w.kinds.includes("draining") || w.kinds.includes("drainingDue");
          expect(result.error).toEqual({
            code: "standing_invite_no_position",
            invite: "standing-1",
            reason: draining ? "chain_draining" : "held_by_another_credential",
          });
          return;
        }
        expect(result.error).toEqual({
          code: "standing_invite_no_position",
          invite: "standing-1",
          retryAt: Math.ceil(Math.min(...frees) / MINUTE) * MINUTE,
        });
      }),
    );
  });
});

describe("the fold over a long life of joins", () => {
  it("keeps, at each position, the last join a list of every join would give", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom(...SEATS), fc.integer({ min: 1, max: 3 })), { maxLength: 40 }),
        (steps) => {
          // Each join binds a generation past its position's last, by a step of 1 to 3, a minute after the one before.
          const generations = new Map<string, number>();
          const every = steps.map(([seat, step], index) => {
            const generation = (generations.get(seat) ?? 0) + step;
            generations.set(seat, generation);
            return { seat, generation, milliseconds: 1_000 + index * MINUTE };
          });
          const events = every.map((each) => joined(each.seat, each.generation, each.milliseconds));
          const expected = Object.fromEntries(
            SEATS.flatMap((seat) => {
              const last = every.findLast((each) => each.seat === seat);
              return last === undefined
                ? []
                : [[seat, { position: id(seat), generation: last.generation, at: at(last.milliseconds) }]];
            }),
          );
          const state = invite(covering(), ...events).state;
          expect(state.status === "issued" ? state.lastJoins : undefined).toEqual(expected);
        },
      ),
    );
  });

  it("throws for a seat whose session is older than this invite's last join there", () => {
    const model = invite(covering(), joined("position-3", 1, 1_000), joined("position-3", 2, 2_000));
    expect(() => joining(model, { ...ALL_FREE, "position-3": ours(1, 1_000) }, { harness: CLAUDE })).toThrow(
      /older than invite standing-1's join of 2/,
    );
  });
});
