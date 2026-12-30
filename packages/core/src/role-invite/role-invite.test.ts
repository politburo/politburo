import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEY } from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import { counting, type RoleInviteWorld, roleInviteWorld } from "../../test-support/role-invite/role-invite-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey } from "../credential/credential.ts";
import type { CommandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { positionId } from "../position-id/position-id.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { type Duration, duration, instant } from "../time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import type { IssueRoleInvite } from "./role-invite.ts";

// Given an applied topology, when IssueRoleInvite or RedeemRoleInvite, then
// the events, the result and the error.

let world: RoleInviteWorld;
beforeEach(async () => {
  world = roleInviteWorld();
  const applied = await world.apply();
  if (!applied.ok) throw new Error(`The topology did not apply: ${applied.error.code}`);
});
afterEach(() => world.dispose());

const HOUR = 3_600_000;
const MINUTE = 60_000;
const WEEK = 7 * 24 * HOUR;
const INVITE_1 = made(roleInviteId("invite-1"));

// The apply gives ids in key order: payments/lead, payments/web/dev, then payments/worker-1 to -3.
const LEAD = "position-1";
const DEV = "position-2";
const WORKERS = ["position-3", "position-4", "position-5"];

function issue(overrides: Partial<IssueRoleInvite> = {}): IssueRoleInvite {
  return {
    commandId: command("issue"),
    topology: made(topologyName("build")),
    team: made(parseTeamPath("payments")),
    role: made(roleName("worker")),
    issuedBy: { kind: "person", id: "ada" },
    ...overrides,
  };
}

function inviting(milliseconds: number): CallContext {
  return counting(milliseconds, "invite");
}

function lifetime(milliseconds: number): Duration {
  return made(duration(milliseconds));
}

/** Issues an invite at 5 000 whose id is `invite`. */
async function issued(overrides: Partial<IssueRoleInvite> = {}, invite = "invite-1"): Promise<void> {
  const result = await world.issue(issue(overrides), { now: made(instant(5_000)), newId: () => invite });
  if (!result.ok) throw new Error(`Expected an invite, got ${result.error.code}`);
}

function redeem(commandId: CommandId, at = 6_000): ReturnType<RoleInviteWorld["redeem"]> {
  return world.redeem({ commandId, invite: INVITE_1 }, { now: made(instant(at)), newId: () => "unused" });
}

/** Binds a session to `position` by an enrolment code, as an earlier report-in would have. */
function boundByCode(position: string) {
  return {
    type: "SessionBound",
    v: 4,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(900)),
    commandId: command(`bind-${position}`),
    payload: { generation: 1, boundBy: { kind: "enrolment_code", id: `code-${position}` }, charterVersion: 1 },
  } as const;
}

describe("the topology the tests apply", () => {
  it("gives its positions ids in key order", async () => {
    // One call after another: two harness calls at once lock the SQLite file.
    const ids = [];
    for (const id of [LEAD, DEV, ...WORKERS]) ids.push((await world.loadPosition(made(positionId(id)))).model.state);
    expect(ids.map((state) => (state.status === "absent" ? "absent" : state.key))).toEqual([
      "payments/lead",
      "payments/web/dev",
      "payments/worker-1",
      "payments/worker-2",
      "payments/worker-3",
    ]);
  });
});

describe("an invite never issued", () => {
  it("loads as absent at stream version 0", async () => {
    const loaded = await world.load(INVITE_1);

    expect(loaded.model.state).toEqual({ status: "absent" });
    expect(loaded.version).toBe(0);
  });

  it("is refused as invalid, and appends nothing", async () => {
    const before = (await world.log()).length;

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "role_invite_invalid" } });
    expect(await world.log()).toHaveLength(before);
  });
});

describe("issuing an invite", () => {
  it("appends one RoleInviteIssued in its own stream, asserted by the person, with the role's positions", async () => {
    const before = (await world.log()).length;
    await issued({ uses: 2 });

    const log = await world.log();
    expect(log.slice(before)).toEqual([
      {
        type: "RoleInviteIssued",
        v: 2,
        stream: { kind: "role-invite", id: "invite-1" },
        streamVersion: 1,
        sequence: before + 1,
        assertedBy: { kind: "person", id: "ada" },
        occurredAt: 5_000,
        recordedAt: 5_000,
        commandId: "issue",
        payload: {
          topology: "build",
          team: "payments",
          role: "worker",
          uses: 2,
          expiresAt: 5_000 + HOUR,
          issuedBy: { kind: "person", id: "ada" },
          target: { kind: "positions", positions: WORKERS },
        },
      },
    ]);
  });

  it("returns the invite's id and what it invites to", async () => {
    const result = await world.issue(issue(), inviting(5_000));

    if (!result.ok) throw new Error(`Expected an invite, got ${result.error.code}`);
    const { text: _text, ...rest } = result.value;
    expect(rest).toEqual({
      id: "invite-1",
      topology: "build",
      team: "payments",
      role: "worker",
      uses: 1,
      expiresAt: 5_000 + HOUR,
    });
  });

  it("gives a text that checks as a role invite for its id under the host's key, and as no enrolment code", async () => {
    const result = await world.issue(issue(), inviting(5_000));

    if (!result.ok) throw new Error(`Expected an invite, got ${result.error.code}`);
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const text = result.value.text;
    expect(await key.verify({ kind: "role_invite", text, subject: roleInviteId })).toEqual({
      ok: true,
      value: "invite-1",
    });
    expect((await key.verify({ kind: "enrolment_code", text, subject: roleInviteId })).ok).toBe(false);
  });

  it("gives the same text again on a retry, and issues nothing again", async () => {
    const first = await world.issue(issue(), inviting(5_000));
    const length = (await world.log()).length;
    const again = await world.issue(issue(), counting(7_000, "other"));

    if (!first.ok || !again.ok) throw new Error("Expected an invite both times");
    expect(again.value.id).toBe("invite-1");
    expect(again.value.text.reveal()).toBe(first.value.text.reveal());
    expect(await world.log()).toHaveLength(length);
  });

  it("stores no invite text, and no part of its code, in any table", async () => {
    const result = await world.issue(issue(), inviting(5_000));

    if (!result.ok) throw new Error(`Expected an invite, got ${result.error.code}`);
    const text = result.value.text.reveal();
    const code = text.slice(text.indexOf(".") + 1);
    const values = await world.everyValue();
    // The search can find what it looks for: the id is stored, in the log.
    expect(values.some((value) => typeof value === "string" && value.includes("invite-1"))).toBe(true);
    for (const secret of [text, code, code.slice(0, 16), code.slice(-16)]) {
      expect(values.filter((value) => typeof value === "string" && value.includes(secret))).toEqual([]);
    }
  });

  it("stores nothing when the host holds no credential key", async () => {
    const bare = roleInviteWorld(new Map());
    try {
      await bare.apply();
      const length = (await bare.log()).length;

      await expect(bare.issue(issue(), inviting(5_000))).rejects.toThrow();
      expect(await bare.log()).toHaveLength(length);
    } finally {
      bare.dispose();
    }
  });

  it("takes only the positions of the role in the team itself, not in a team below it", async () => {
    await issued({ team: made(parseTeamPath("payments/web")) });

    const { model } = await world.load(INVITE_1);
    expect(model.state.status === "issued" && model.state.target).toEqual({ kind: "positions", positions: [DEV] });
  });

  it("records only the issuer's kind and id, whatever else the command's issuer carries", async () => {
    await issued({ issuedBy: { kind: "person", id: "ada", ...{ name: "Ada" } } });

    const { model } = await world.load(INVITE_1);
    expect(model.state.status === "issued" && model.state.issuedBy).toEqual({ kind: "person", id: "ada" });
  });

  it("gives the same invite on a retry by the same issuer, and appends nothing", async () => {
    const first = await world.issue(issue(), inviting(5_000));
    const length = (await world.log()).length;

    const again = await world.issue(issue({ uses: 3 }), { now: made(instant(9_000)), newId: () => "invite-9" });

    expect(again).toEqual(first);
    expect(await world.log()).toHaveLength(length);
  });

  it("refuses a retry by another issuer who does not own the topology, as a new command of theirs", async () => {
    await issued();
    const length = (await world.log()).length;

    const again = await world.issue(issue({ issuedBy: { kind: "person", id: "bea" } }), counting(5_000, "bea"));
    expect(again.ok ? undefined : again.error.code).toBe("role_invite_not_owner");
    expect(await world.log()).toHaveLength(length);
  });

  it("throws on a retry by another issuer, for an invite or a refusal alike", async () => {
    await issued();
    await world.given(firstOwnerBound("bea"));
    await expect(
      world.issue(issue({ issuedBy: { kind: "person", id: "bea" } }), counting(5_000, "bea")),
    ).rejects.toThrow(/handled for issuer ada, and sent again by bea/);

    const refused = { commandId: command("refused"), issuedBy: { kind: "person", id: "cy" } } as const;
    await world.issue(issue(refused), counting(5_000, "refused"));
    await expect(
      world.issue(issue({ ...refused, issuedBy: { kind: "person", id: "ada" } }), counting(5_000, "again")),
    ).rejects.toThrow(/handled for issuer cy, and sent again by ada/);
  });
});

describe("who may issue an invite", () => {
  it("is refused to a person who is not an owner, before the role is looked at", async () => {
    const result = await world.issue(
      issue({ issuedBy: { kind: "person", id: "bea" }, role: made(roleName("nobody")) }),
      inviting(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "role_invite_not_owner" } });
  });

  it("is refused for a topology never applied, as a role unknown", async () => {
    await world.given(firstOwnerBound("ada", "other"));

    const result = await world.issue(issue({ topology: made(topologyName("other")) }), inviting(5_000));

    expect(result).toEqual({ ok: false, error: { code: "role_unknown" } });
  });

  it("is refused for a role no position of the team holds, and appends nothing", async () => {
    const before = (await world.log()).length;

    expect(await world.issue(issue({ role: made(roleName("reviewer")) }), inviting(5_000))).toEqual({
      ok: false,
      error: { code: "role_unknown" },
    });
    expect(await world.issue(issue({ team: made(parseTeamPath("billing")) }), inviting(5_000))).toEqual({
      ok: false,
      error: { code: "role_unknown" },
    });
    expect(await world.log()).toHaveLength(before);
  });
});

describe("the uses of an invite", () => {
  async function usesFor(uses: number): Promise<unknown> {
    const name = String(uses).replace(".", "-");
    const result = await world.issue(issue({ commandId: command(`issue-${name}`), uses }), {
      now: made(instant(5_000)),
      newId: () => `invite-${name}`,
    });
    return result.ok ? result.value.uses : result.error;
  }

  it("are one when the command gives none", async () => {
    const result = await world.issue(issue(), inviting(5_000));

    expect(result.ok && result.value.uses).toBe(1);
  });

  it("are one at least: one is accepted, none refused", async () => {
    expect(await usesFor(1)).toBe(1);
    expect(await usesFor(0)).toEqual({ code: "role_invite_uses_out_of_range" });
  });

  it("are the role's number of positions at most: three are accepted, four refused", async () => {
    expect(await usesFor(3)).toBe(3);
    expect(await usesFor(4)).toEqual({ code: "role_invite_uses_out_of_range" });
  });

  it("are a whole number", async () => {
    expect(await usesFor(1.5)).toEqual({ code: "role_invite_uses_out_of_range" });
  });
});

describe("the lifetime of an invite", () => {
  async function expiryFor(milliseconds: number): Promise<unknown> {
    const result = await world.issue(
      issue({ commandId: command(`issue-${milliseconds}`), lifetime: lifetime(milliseconds) }),
      { now: made(instant(5_000)), newId: () => `invite-${milliseconds}` },
    );
    return result.ok ? result.value.expiresAt - 5_000 : result.error;
  }

  it("is an hour when the command gives none", async () => {
    const result = await world.issue(issue(), inviting(5_000));

    expect(result.ok && result.value.expiresAt).toBe(5_000 + HOUR);
  });

  it("is one minute at least: a minute is accepted, a millisecond less refused", async () => {
    expect(await expiryFor(MINUTE)).toBe(MINUTE);
    expect(await expiryFor(MINUTE - 1)).toEqual({ code: "role_invite_lifetime_out_of_range" });
  });

  it("is seven days at most: seven days are accepted, a millisecond more refused", async () => {
    expect(await expiryFor(WEEK)).toBe(WEEK);
    expect(await expiryFor(WEEK + 1)).toEqual({ code: "role_invite_lifetime_out_of_range" });
  });

  it("is judged after the uses", async () => {
    const result = await world.issue(issue({ uses: 0, lifetime: lifetime(WEEK + 1) }), inviting(5_000));

    expect(result).toEqual({ ok: false, error: { code: "role_invite_uses_out_of_range" } });
  });
});

describe("redeeming an invite", () => {
  it("takes the first position with no session, binds it in the same command, and records which it took", async () => {
    await issued();
    const before = (await world.log()).length;

    const result = await redeem(command("redeem"));

    expect(result).toEqual({ ok: true, value: { position: WORKERS[0], generation: 1, charterVersion: 1 } });
    expect((await world.log()).slice(before)).toEqual([
      {
        type: "RoleInviteRedeemed",
        v: 1,
        stream: { kind: "role-invite", id: "invite-1" },
        streamVersion: 2,
        sequence: before + 1,
        assertedBy: { kind: "control_plane" },
        occurredAt: 6_000,
        recordedAt: 6_000,
        commandId: "redeem",
        payload: { position: WORKERS[0] },
      },
      {
        type: "SessionBound",
        v: 4,
        stream: { kind: "position", id: WORKERS[0] },
        streamVersion: 2,
        sequence: before + 2,
        assertedBy: { kind: "control_plane" },
        occurredAt: 6_000,
        recordedAt: 6_000,
        commandId: "redeem",
        payload: { generation: 1, boundBy: { kind: "role_invite", id: "invite-1" }, charterVersion: 1 },
      },
    ]);
  });

  it("never takes a position bound now, by its first session or a later one", async () => {
    const [first, second, third] = WORKERS;
    if (first === undefined || second === undefined || third === undefined) throw new Error("Three workers");
    await world.given(boundByCode(first), boundByCode(second), {
      ...boundByCode(second),
      commandId: command("rebind"),
      payload: { ...boundByCode(second).payload, generation: 2 },
    });
    await issued();

    expect(await redeem(command("redeem"))).toEqual({
      ok: true,
      value: { position: third, generation: 1, charterVersion: 1 },
    });
  });

  it("is refused when every one of its positions is bound, and appends nothing", async () => {
    await world.given(...WORKERS.map(boundByCode));
    await issued();
    const before = (await world.log()).length;

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "role_invite_no_position" } });
    expect(await world.log()).toHaveLength(before);
  });

  it("takes two different positions in two redemptions one after another, and refuses a third once none is left", async () => {
    await world.given(boundByCode(WORKERS[2] ?? ""));
    await issued({ uses: 3 });

    expect(await redeem(command("redeem-1"))).toEqual({
      ok: true,
      value: { position: WORKERS[0], generation: 1, charterVersion: 1 },
    });
    expect(await redeem(command("redeem-2"))).toEqual({
      ok: true,
      value: { position: WORKERS[1], generation: 1, charterVersion: 1 },
    });
    expect(await redeem(command("redeem-3"))).toEqual({ ok: false, error: { code: "role_invite_no_position" } });
  });

  it("returns the position it took the first time on a retry, and redeems and binds nothing again", async () => {
    await issued({ uses: 2 });
    const first = await redeem(command("redeem"));
    const length = (await world.log()).length;

    const again = await redeem(command("redeem"), 7_000);

    expect(again).toEqual(first);
    expect(await world.log()).toHaveLength(length);
  });

  it("throws on a retry of a redemption's command id for another invite", async () => {
    await issued({ uses: 2 });
    await issued({ commandId: command("issue-2") }, "invite-2");
    await redeem(command("redeem"));

    await expect(
      world.redeem(
        { commandId: command("redeem"), invite: made(roleInviteId("invite-2")) },
        { now: made(instant(6_000)), newId: () => "unused" },
      ),
    ).rejects.toThrow(/handled for invite invite-1, and sent again for invite-2/);
  });

  it("throws on a retry of a refusal's command id for another invite", async () => {
    await issued();
    await world.redeem(
      { commandId: command("redeem"), invite: made(roleInviteId("missing")) },
      { now: made(instant(6_000)), newId: () => "unused" },
    );

    await expect(redeem(command("redeem"))).rejects.toThrow(/handled for invite missing, and sent again for invite-1/);
  });
});

describe("when an invite is spent or its time is past", () => {
  it("is refused as used once its uses are taken, though positions are left", async () => {
    await issued({ uses: 1 });
    await redeem(command("redeem-1"));

    expect(await redeem(command("redeem-2"))).toEqual({ ok: false, error: { code: "role_invite_used" } });
  });

  it("is accepted a millisecond before its expiry, and refused at it", async () => {
    await issued({ uses: 2 });

    expect((await redeem(command("redeem-1"), 5_000 + HOUR - 1)).ok).toBe(true);
    expect(await redeem(command("redeem-2"), 5_000 + HOUR)).toEqual({
      ok: false,
      error: { code: "role_invite_expired" },
    });
  });

  it("is told it is used, not expired, when it is both", async () => {
    await issued({ uses: 1 });
    await redeem(command("redeem-1"));

    expect(await redeem(command("redeem-2"), 5_000 + 2 * HOUR)).toEqual({
      ok: false,
      error: { code: "role_invite_used" },
    });
  });

  it("is told it is expired, not that no position is left, when it is both", async () => {
    await world.given(...WORKERS.map(boundByCode));
    await issued();

    expect(await redeem(command("redeem"), 5_000 + HOUR)).toEqual({
      ok: false,
      error: { code: "role_invite_expired" },
    });
  });
});

describe("an invite some of whose positions an apply retired", () => {
  /** Retires `position`, never bound, as a re-apply to version 2 would. */
  function retired(position: string) {
    return {
      type: "PositionRetired",
      v: 1,
      stream: { kind: "position", id: position },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(5_500)),
      commandId: command(`retire-${position}`),
      payload: { topologyVersion: 2 },
    } as const;
  }

  it("binds a session to a free position that is not retired, never to the retired one before it", async () => {
    const [first, second] = WORKERS;
    if (first === undefined || second === undefined) throw new Error("Two workers");
    await issued();
    await world.given(retired(first));

    expect(await redeem(command("redeem"))).toEqual({
      ok: true,
      value: { position: second, generation: 1, charterVersion: 1 },
    });
  });

  it("is refused as outdated, not as having no position, when every one of its positions is retired, and appends nothing", async () => {
    await issued();
    await world.given(...WORKERS.map(retired));
    const before = await world.log();

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "role_invite_outdated" } });
    expect(await world.log()).toEqual(before);
  });

  it("is refused as outdated when those not retired are bound", async () => {
    const [first, second, third] = WORKERS;
    if (first === undefined || second === undefined || third === undefined) throw new Error("Three workers");
    await world.given(boundByCode(first), boundByCode(third));
    await issued();
    await world.given(retired(second));

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "role_invite_outdated" } });
  });
});

describe("an invite one of whose positions drains", () => {
  // Nothing writes a drain yet, so a worker's is given: bound by a code, then drained by an apply of version 2 that
  // no longer holds its key.
  function drained(position: string) {
    return [
      boundByCode(position),
      {
        type: "PositionDrainApplied",
        v: 2,
        stream: { kind: "position", id: position },
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(5_500)),
        commandId: command(`drain-${position}`),
        payload: { topologyVersion: 2, generation: 1 },
      },
    ] as const;
  }

  it("passes over it to a free one, since its session is handing over", async () => {
    const [first, second] = WORKERS;
    if (first === undefined || second === undefined) throw new Error("Two workers");
    await world.given(...drained(first));
    await issued();

    expect(await redeem(command("redeem"))).toEqual({
      ok: true,
      value: { position: second, generation: 1, charterVersion: 1 },
    });
  });

  it("is refused as position_draining when the others are bound, and appends nothing", async () => {
    const [first, second, third] = WORKERS;
    if (first === undefined || second === undefined || third === undefined) throw new Error("Three workers");
    await world.given(boundByCode(first), ...drained(second), boundByCode(third));
    await issued();
    const before = await world.log();

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "position_draining" } });
    expect(await world.log()).toEqual(before);
  });

  it("is refused as outdated when another was retired, since the role has changed for good", async () => {
    const [first, second, third] = WORKERS;
    if (first === undefined || second === undefined || third === undefined) throw new Error("Three workers");
    await world.given(...drained(first), boundByCode(third));
    await issued();
    await world.given({
      type: "PositionRetired",
      v: 1,
      stream: { kind: "position", id: second },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(5_500)),
      commandId: command(`retire-${second}`),
      payload: { topologyVersion: 2 },
    });

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "role_invite_outdated" } });
  });
});

describe("an invite whose positions the topology no longer has", () => {
  /** An invite issued, as a later re-apply could leave it, for `positions`. */
  function issuedFor(positions: readonly string[]) {
    return {
      type: "RoleInviteIssued",
      v: 1,
      stream: { kind: "role-invite", id: "invite-1" },
      assertedBy: { kind: "person", id: "ada" },
      occurredAt: made(instant(5_000)),
      commandId: command("issue"),
      payload: {
        topology: "build",
        team: "payments",
        role: "worker",
        uses: 2,
        expiresAt: 5_000 + HOUR,
        issuedBy: { kind: "person", id: "ada" },
        positions,
      },
    } as const;
  }

  it("is refused as outdated when one of its positions is gone, though another is free", async () => {
    await world.given(issuedFor([...WORKERS, "position-9"]));

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "role_invite_outdated" } });
  });

  it("is refused as outdated when every one of its positions is gone, and appends nothing", async () => {
    await world.given(issuedFor(["position-8", "position-9"]));
    const before = await world.log();

    expect(await redeem(command("redeem"))).toEqual({ ok: false, error: { code: "role_invite_outdated" } });
    expect(await world.log()).toEqual(before);
  });

  it("is told it is expired, not outdated, when it is both", async () => {
    await world.given(issuedFor(["position-8", "position-9"]));

    expect(await redeem(command("redeem"), 5_000 + HOUR)).toEqual({
      ok: false,
      error: { code: "role_invite_expired" },
    });
  });
});
