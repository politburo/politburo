import { beforeAll, describe, expect, it } from "vitest";
import { KEY } from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import {
  type Applied,
  applied,
  context,
  INVITE,
  id,
  invite,
} from "../../test-support/standing-invite/standing-invite-given.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey } from "../credential/credential.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { Secret } from "../secret/secret.ts";
import { standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { holdsStandingInvite, STANDING_INVITE_MARK } from "../standing-invite-text/standing-invite-text.ts";
import { type Duration, duration, instant } from "../time/time.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import {
  type IssueStandingInviteAs,
  readStandingInviteText,
  STANDING_INVITE_LIFETIME_DEFAULT,
  STANDING_INVITE_LIFETIME_MAX,
  STANDING_INVITE_LIFETIME_MIN,
  StandingInvite,
  standingInviteText,
} from "./standing-invite.ts";
import type { StandingInviteIssued } from "./standing-invite-events.ts";
import { type StandingInviteEvent, standingInviteEvents } from "./standing-invite-events.ts";

// Given the applied topology of the role invite world, when an owner issues
// or revokes a standing invite, then its event or the refusal. The decisions
// are pure, so the models are folded from events and no harness runs.

let given: Applied;
beforeAll(async () => {
  given = await applied();
});

const DAY = 24 * 3_600_000;
const NOW = 5_000;

function asked(overrides: Partial<IssueStandingInviteAs> = {}): IssueStandingInviteAs {
  return {
    commandId: command("issue"),
    invite: INVITE,
    topology: made(topologyName("build")),
    covers: { kind: "role", team: made(parseTeamPath("payments")), role: made(roleName("worker")) },
    issuedBy: { kind: "person", id: "ada" },
    ...overrides,
  };
}

function workers(seats?: number): IssueStandingInviteAs["covers"] {
  return {
    kind: "role",
    team: made(parseTeamPath("payments")),
    role: made(roleName("worker")),
    ...(seats === undefined ? {} : { seats }),
  };
}

function lifetime(milliseconds: number): Duration {
  return made(duration(milliseconds));
}

function issuing(overrides: Partial<IssueStandingInviteAs> = {}, bindings = given.bindings) {
  return StandingInvite.fromEvents([]).issue(asked(overrides), { bindings, topology: given.topology }, context(NOW));
}

function revoking(model: StandingInvite, person = "ada", bindings = given.bindings, topology = "build") {
  return model.revoke(
    {
      commandId: command("revoke"),
      topology: made(topologyName(topology)),
      invite: INVITE,
      revokedBy: { kind: "person", id: person },
    },
    bindings,
    context(9_000),
  );
}

/** The invite `issuing` gives, folded. */
function issued(overrides: Partial<IssueStandingInviteAs> = {}): StandingInvite {
  const result = issuing(overrides);
  if (!result.ok) throw new Error(`Expected an invite, got ${result.error.code}`);
  const [event] = result.value;
  if (event === undefined) throw new Error("Expected one issue");
  return invite({ ...readIssue(event), recordedAt: event.occurredAt });
}

function readIssue(event: StandingInviteIssued): StandingInviteEvent {
  const { type, v, payload } = event;
  return { ...event, ...standingInviteEvents.parse({ type, v, payload }) };
}

/** Bindings with a second owner, `grace`, beside `ada`. */
function withGrace(): RoleBindings {
  const second = { ...firstOwnerBound("grace"), commandId: command("bind-grace") };
  const base = firstOwnerBound("ada");
  return RoleBindings.fromEvents(
    [base, second].map((event, index) => ({
      ...event,
      v: 2 as const,
      streamVersion: index + 1,
      sequence: index + 1,
      recordedAt: made(instant(500)),
    })),
  );
}

describe("a standing invite's text", () => {
  it("begins with its mark and reads back as the invite's id under the same key", async () => {
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const text = await standingInviteText(key, INVITE);

    expect(text.reveal().startsWith(STANDING_INVITE_MARK)).toBe(true);
    expect(await readStandingInviteText(key, text)).toEqual({ ok: true, value: "standing-1" });
  });

  it("is refused without its mark, and a role invite's text is refused with the mark put before it", async () => {
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const text = (await standingInviteText(key, INVITE)).reveal();
    const roleInvite = (await key.sign("role_invite", made(roleInviteId("standing-1")))).reveal();

    expect((await readStandingInviteText(key, new Secret(text.slice(STANDING_INVITE_MARK.length)))).ok).toBe(false);
    expect((await readStandingInviteText(key, new Secret(`${STANDING_INVITE_MARK}${roleInvite}`))).ok).toBe(false);
  });

  it("is refused when its mark is another of the same length, so the mark is checked and not only cut off", async () => {
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const text = (await standingInviteText(key, INVITE)).reveal();
    const other = `pbsx_${text.slice(STANDING_INVITE_MARK.length)}`;

    expect(other.length).toBe(text.length);
    expect(await readStandingInviteText(key, new Secret(other))).toEqual({
      ok: false,
      error: { code: "credential_invalid" },
    });
  });

  it("is what the check for invites in request text finds, with the one mark both use", async () => {
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const text = (await standingInviteText(key, INVITE)).reveal();

    expect(holdsStandingInvite(`see ${text} here`)).toBe(true);
  });

  it("is refused when one character of its signature changes", async () => {
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const text = (await standingInviteText(key, INVITE)).reveal();
    const last = text.at(-1) === "0" ? "1" : "0";

    expect((await readStandingInviteText(key, new Secret(`${text.slice(0, -1)}${last}`))).ok).toBe(false);
  });
});

describe("issuing a standing invite", () => {
  it("records every position of the role, one seat and no word to direct by default, for 90 days, asserted by the owner", () => {
    expect(issuing()).toEqual({
      ok: true,
      value: [
        {
          type: "StandingInviteIssued",
          v: 2,
          stream: { kind: "standing-invite", id: "standing-1" },
          assertedBy: { kind: "person", id: "ada" },
          occurredAt: NOW,
          commandId: "issue",
          payload: {
            topology: "build",
            covers: {
              kind: "role",
              team: "payments",
              role: "worker",
              positions: ["position-3", "position-4", "position-5"],
              seats: 1,
              direct: "not_allowed",
            },
            expiresAt: NOW + 90 * DAY,
            issuedBy: { kind: "person", id: "ada" },
            replaces: [],
          },
        },
      ],
    });
    expect(STANDING_INVITE_LIFETIME_DEFAULT).toBe(90 * DAY);
  });

  it("records the seats asked, beside every position of the role in the topology's order, the role's own team only", () => {
    const result = issuing({ covers: workers(2) });

    if (!result.ok) throw new Error(result.error.code);
    expect(result.value[0]?.payload).toMatchObject({
      covers: { positions: ["position-3", "position-4", "position-5"], seats: 2 },
    });
  });

  it("takes every seat at the bound, the role's number of positions, and refuses one past it", () => {
    expect(issuing({ covers: workers(3) }).ok).toBe(true);
    expect(issuing({ covers: workers(4) })).toEqual({
      ok: false,
      error: { code: "standing_invite_seats_out_of_range", issuer: "ada" },
    });
  });

  it("takes one seat at the low bound and refuses none, a fraction and a negative number", () => {
    expect(issuing({ covers: workers(1) }).ok).toBe(true);
    for (const seats of [0, 1.5, -1]) {
      expect(issuing({ covers: workers(seats) })).toEqual({
        ok: false,
        error: { code: "standing_invite_seats_out_of_range", issuer: "ada" },
      });
    }
  });

  it("takes a lifetime of a minute and of 365 days, and refuses a millisecond less and a millisecond more", () => {
    expect(STANDING_INVITE_LIFETIME_MIN).toBe(60_000);
    expect(STANDING_INVITE_LIFETIME_MAX).toBe(365 * DAY);
    const outside = { ok: false, error: { code: "standing_invite_lifetime_out_of_range", issuer: "ada" } };
    expect(issuing({ lifetime: lifetime(60_000) })).toMatchObject({
      ok: true,
      value: [{ payload: { expiresAt: NOW + 60_000 } }],
    });
    expect(issuing({ lifetime: lifetime(60_000 - 1) })).toEqual(outside);
    expect(issuing({ lifetime: lifetime(365 * DAY) })).toMatchObject({
      ok: true,
      value: [{ payload: { expiresAt: NOW + 365 * DAY } }],
    });
    expect(issuing({ lifetime: lifetime(365 * DAY + 1) })).toEqual(outside);
  });

  it("covers one position by its key, without the owner's word for a role that does not direct", () => {
    const result = issuing({ covers: { kind: "position", position: made(parsePositionKey("payments/worker-2")) } });

    expect(result).toMatchObject({
      ok: true,
      value: [{ payload: { covers: { kind: "position", position: "position-4", direct: "not_allowed" } } }],
    });
  });

  it("refuses a role that directs, as a role, and as one position without the owner's word", () => {
    const refused = { ok: false, error: { code: "standing_invite_direct_not_allowed", issuer: "ada" } };
    const lead = made(parsePositionKey("payments/lead"));

    expect(
      issuing({ covers: { kind: "role", team: made(parseTeamPath("payments")), role: made(roleName("lead")) } }),
    ).toEqual(refused);
    expect(issuing({ covers: { kind: "position", position: lead } })).toEqual(refused);
  });

  it("covers a role that directs with the owner's word, at one seat, and records it", () => {
    const leads = { kind: "role", team: made(parseTeamPath("payments")), role: made(roleName("lead")) } as const;

    expect(issuing({ covers: { ...leads, direct: "allowed" } })).toMatchObject({
      ok: true,
      value: [{ payload: { covers: { kind: "role", positions: ["position-1"], seats: 1, direct: "allowed" } } }],
    });
  });

  it("refuses the word to direct with more than one seat, which one seat takes", () => {
    expect(issuing({ covers: { ...workers(1), direct: "allowed" } }).ok).toBe(true);
    expect(issuing({ covers: { ...workers(2), direct: "allowed" } })).toEqual({
      ok: false,
      error: { code: "standing_invite_seats_out_of_range", issuer: "ada" },
    });
  });

  it("covers one position whose role directs with the owner's word, and records it", () => {
    const lead = made(parsePositionKey("payments/lead"));

    expect(issuing({ covers: { kind: "position", position: lead, direct: "allowed" } })).toMatchObject({
      ok: true,
      value: [{ payload: { covers: { kind: "position", position: "position-1", direct: "allowed" } } }],
    });
  });

  it("refuses a key the topology does not hold, and a role it holds no position of", () => {
    expect(issuing({ covers: { kind: "position", position: made(parsePositionKey("payments/nobody")) } })).toEqual({
      ok: false,
      error: { code: "position_unknown", issuer: "ada" },
    });
    expect(
      issuing({ covers: { kind: "role", team: made(parseTeamPath("payments")), role: made(roleName("dev")) } }),
    ).toEqual({
      ok: false,
      error: { code: "role_unknown", issuer: "ada" },
    });
    // The web team's worker is not one of payments' workers.
    expect(
      issuing({ covers: { kind: "role", team: made(parseTeamPath("payments/web")), role: made(roleName("worker")) } }),
    ).toMatchObject({
      ok: true,
      value: [{ payload: { covers: { positions: ["position-2"], seats: 1 } } }],
    });
  });

  it("refuses anyone not an owner first, before the cover or the lifetime", () => {
    expect(
      issuing({
        issuedBy: { kind: "person", id: "mallory" },
        covers: workers(9),
        lifetime: lifetime(1),
      }),
    ).toEqual({ ok: false, error: { code: "standing_invite_not_owner", issuer: "mallory" } });
  });

  it("judges the cover before the lifetime, and the lifetime before whether the role directs", () => {
    const lead = made(parsePositionKey("payments/lead"));
    expect(issuing({ covers: workers(9), lifetime: lifetime(1) })).toMatchObject({
      error: { code: "standing_invite_seats_out_of_range" },
    });
    expect(issuing({ covers: { kind: "position", position: lead }, lifetime: lifetime(1) })).toMatchObject({
      error: { code: "standing_invite_lifetime_out_of_range" },
    });
  });

  it("copies the issuer's id alone, so a key the caller's object carries does not reach the event", () => {
    const issuedBy = { kind: "person", id: "ada", name: "Ada" } as const;
    const result = issuing({ issuedBy });

    expect(result).toMatchObject({ ok: true, value: [{ payload: { issuedBy: { kind: "person", id: "ada" } } }] });
    expect(result.ok && result.value[0]?.payload).not.toHaveProperty("issuedBy.name");
  });

  it("throws for an id already issued, which the call context never gives twice", () => {
    expect(() => issued().issue(asked(), { bindings: given.bindings, topology: given.topology }, context(NOW))).toThrow(
      /already issued/,
    );
  });
});

describe("revoking a standing invite", () => {
  it("records who revoked it, asserted by them", () => {
    expect(revoking(issued())).toEqual({
      ok: true,
      value: [
        {
          type: "StandingInviteRevoked",
          v: 1,
          stream: { kind: "standing-invite", id: "standing-1" },
          assertedBy: { kind: "person", id: "ada" },
          occurredAt: 9_000,
          commandId: "revoke",
          payload: { revokedBy: { kind: "person", id: "ada" } },
        },
      ],
    });
  });

  it("is open to any owner of the topology now, not only the issuer", () => {
    expect(revoking(issued(), "grace", withGrace())).toMatchObject({ ok: true });
  });

  it("refuses a revoke that names another topology as an invite it does not know, before its owners are asked", () => {
    expect(revoking(issued(), "ada", given.bindings, "other")).toEqual({
      ok: false,
      error: { code: "standing_invite_invalid", invite: "standing-1", issuer: "ada" },
    });
    expect(revoking(issued(), "mallory", given.bindings, "other")).toMatchObject({
      error: { code: "standing_invite_invalid" },
    });
  });

  it("refuses an invite never issued, then anyone not an owner, then one revoked already", () => {
    const never = StandingInvite.fromEvents([]);
    expect(revoking(never, "mallory")).toEqual({
      ok: false,
      error: { code: "standing_invite_invalid", invite: "standing-1", issuer: "mallory" },
    });
    const model = issued();
    expect(revoking(model, "mallory")).toEqual({
      ok: false,
      error: { code: "standing_invite_not_owner", invite: "standing-1", issuer: "mallory" },
    });
    const result = revoking(model);
    if (!result.ok) throw new Error(result.error.code);
    const [event] = result.value;
    if (event === undefined) throw new Error("Expected a revocation");
    const revoked = foldedWith(model, event);
    expect(revoking(revoked, "mallory")).toMatchObject({ error: { code: "standing_invite_not_owner" } });
    expect(revoking(revoked)).toEqual({
      ok: false,
      error: { code: "standing_invite_revoked", invite: "standing-1", issuer: "ada" },
    });
  });

  // A revoke stored after a replacement would make the fold throw at every
  // load of the invite, so each join and issue of its chain would fail.
  it("refuses one replaced already as revoked", () => {
    const model = issued();
    const result = revoking(model);
    if (!result.ok) throw new Error(result.error.code);
    const [event] = result.value;
    if (event === undefined || event.type !== "StandingInviteRevoked") throw new Error("Expected a revocation");
    const replaced = foldedWith(model, {
      ...event,
      payload: { ...event.payload, replacedBy: made(standingInviteId("standing-2")) },
    });
    expect(replaced.state).toMatchObject({ revoked: { kind: "replaced" } });
    expect(revoking(replaced)).toEqual({
      ok: false,
      error: { code: "standing_invite_revoked", invite: "standing-1", issuer: "ada" },
    });
  });
});

describe("the fold over a standing invite's events", () => {
  it("is absent with no events, and issued with no joins after its issue", () => {
    expect(StandingInvite.fromEvents([]).state).toEqual({ status: "absent" });
    expect(issued().state).toMatchObject({ status: "issued", id: "standing-1", lastJoins: {} });
  });

  it("throws for a join of a position the invite does not cover", () => {
    const model = issued();
    expect(() =>
      foldedWith(model, {
        type: "StandingInviteRedeemed",
        v: 1,
        stream: StandingInvite.stream(INVITE),
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(6_000)),
        commandId: command("join"),
        payload: { position: id("position-1"), generation: 1 },
      }),
    ).toThrow(/does not cover/);
  });

  it("throws for a join after a revocation, at its expiry, and one past it as well", () => {
    const revoked = foldedWith(issued(), {
      type: "StandingInviteRevoked",
      v: 1,
      stream: StandingInvite.stream(INVITE),
      assertedBy: { kind: "person", id: "ada" },
      occurredAt: made(instant(6_000)),
      commandId: command("revoke"),
      payload: { revokedBy: { kind: "person", id: "ada" } },
    });
    expect(() => foldedWith(revoked, redeemed(7_000, "position-3", 1))).toThrow(/admits nobody new/);
    const expiry = NOW + 90 * DAY;
    expect(() => foldedWith(issued(), redeemed(expiry - 1, "position-3", 1))).not.toThrow();
    expect(() => foldedWith(issued(), redeemed(expiry, "position-3", 1))).toThrow(/admits nobody new/);
  });

  it("throws for a join that binds no later generation of its position than the join before it", () => {
    const once = foldedWith(issued(), redeemed(6_000, "position-3", 2));
    const twice = foldedWith(once, redeemed(7_000, "position-3", 3));
    const another = foldedWith(twice, redeemed(8_000, "position-4", 1));
    expect(once.state).toMatchObject({ lastJoins: { "position-3": { generation: 2 } } });
    expect(twice.state).toMatchObject({ lastJoins: { "position-3": { generation: 3 } } });
    if (another.state.status !== "issued") throw new Error("Expected an issued invite");
    expect(Object.isFrozen(another.state.lastJoins)).toBe(true);
    expect(another.state.lastJoins).toMatchObject({ "position-3": { generation: 3 }, "position-4": { generation: 1 } });
    expect(() => foldedWith(once, redeemed(7_000, "position-3", 2))).toThrow(/not past its join of 2/);
    expect(() => foldedWith(once, redeemed(7_000, "position-4", 1))).not.toThrow();
  });

  it("throws for a second issue, and for an issue in a stream whose id does not parse", () => {
    const result = issuing();
    if (!result.ok) throw new Error(result.error.code);
    const [written] = result.value;
    if (written === undefined) throw new Error("Expected an issue");
    const event = readIssue(written);
    expect(() => foldedWith(issued(), event)).toThrow(/cannot follow an invite that is issued/);
    expect(() =>
      StandingInvite.fromEvents([
        {
          ...event,
          stream: { kind: "standing-invite", id: "not an id" },
          streamVersion: 1,
          sequence: 1,
          recordedAt: event.occurredAt,
        },
      ]),
    ).toThrow(/does not parse/);
  });

  it("throws for a join or a revocation before an issue, and for a second revocation", () => {
    const revoked: StandingInviteEvent = {
      type: "StandingInviteRevoked",
      v: 1,
      stream: StandingInvite.stream(INVITE),
      assertedBy: { kind: "person", id: "ada" },
      occurredAt: made(instant(6_000)),
      commandId: command("revoke"),
      payload: { revokedBy: { kind: "person", id: "ada" } },
    };
    expect(() => foldedWith(StandingInvite.fromEvents([]), revoked)).toThrow(/absent/);
    expect(() => foldedWith(foldedWith(issued(), revoked), revoked)).toThrow(/revoked already/);
  });
});

/** A join recorded at `at` that bound `generation` of `position`. */
function redeemed(at: number, position: string, generation: number): StandingInviteEvent {
  return {
    type: "StandingInviteRedeemed",
    v: 1,
    stream: StandingInvite.stream(INVITE),
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(at)),
    commandId: command(`join-${at}`),
    payload: { position: id(position), generation },
  };
}

/** The model with `event` folded after its own events, as a load would give it. */
function foldedWith(model: StandingInvite, event: StandingInviteEvent): StandingInvite {
  const earlier = history(model);
  return StandingInvite.fromEvents([
    ...earlier,
    {
      ...event,
      streamVersion: earlier.length + 1,
      sequence: earlier.length + 1,
      recordedAt: event.occurredAt,
    },
  ]);
}

// Events that fold to a model's state, rebuilt from it: an issue, the last
// join at each position and a revocation. Earlier joins at a position are not
// in the state, so a model folded from two joins of one seat is not rebuilt
// from the events it came from.
function history(model: StandingInvite): Parameters<typeof StandingInvite.fromEvents>[0] {
  const state = model.state;
  if (state.status === "absent") return [];
  const { status: _status, id: _id, lastJoins, revoked, ...payload } = state;
  const joins = Object.values(lastJoins).filter((each) => each !== undefined);
  const stream = StandingInvite.stream(INVITE);
  const events: StandingInviteEvent[] = [
    {
      type: "StandingInviteIssued",
      v: 2,
      stream,
      assertedBy: { kind: "person", id: payload.issuedBy.id },
      occurredAt: made(instant(NOW)),
      commandId: command("issue"),
      payload,
    },
    ...joins.map(
      ({ at, ...joined }, index): StandingInviteEvent => ({
        type: "StandingInviteRedeemed",
        v: 1,
        stream,
        assertedBy: { kind: "control_plane" },
        occurredAt: at,
        commandId: command(`join-${index}`),
        payload: joined,
      }),
    ),
    ...(revoked === undefined
      ? []
      : [
          {
            type: "StandingInviteRevoked",
            v: 1,
            stream,
            assertedBy: { kind: "person", id: revoked.by },
            occurredAt: revoked.at,
            commandId: command("revoke"),
            payload: { revokedBy: { kind: "person", id: revoked.by } },
          } satisfies StandingInviteEvent,
        ]),
  ];
  return events.map((event, index) => ({
    ...event,
    streamVersion: index + 1,
    sequence: index + 1,
    recordedAt: event.occurredAt,
  }));
}
