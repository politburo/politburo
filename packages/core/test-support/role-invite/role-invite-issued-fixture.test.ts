import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { parseEvent } from "../../src/model/model.ts";
import { RoleInvite } from "../../src/role-invite/role-invite.ts";
import { roleInviteId } from "../../src/role-invite-id/role-invite-id.ts";
import { duration, instant } from "../../src/time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, made } from "../topology/topology-world.ts";
import { type RoleInviteWorld, roleInviteWorld } from "./role-invite-world.ts";

// The stored RoleInviteIssued v1, written by version 1 and reopened by every
// later one. It is written as the code writes it: by IssueRoleInvite, for two
// uses of the three workers of `payments`, lasting a day.

const ISSUED_AT = 1_797_379_200_000;

let world: RoleInviteWorld;
beforeEach(() => {
  world = roleInviteWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<StoredEvent> {
  const applied = await world.apply();
  if (!applied.ok) throw new Error(`The topology did not apply: ${applied.error.code}`);
  const issued = await world.issue(
    {
      commandId: command("issue"),
      topology: made(topologyName("build")),
      team: made(parseTeamPath("payments")),
      role: made(roleName("worker")),
      uses: 2,
      lifetime: made(duration(24 * 3_600_000)),
      issuedBy: { kind: "person", id: "ada" },
    },
    { now: made(instant(ISSUED_AT)), newId: () => "invite-1" },
  );
  if (!issued.ok) throw new Error(`Expected an invite, got ${issued.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "RoleInviteIssued");
  if (event === undefined || rest.length > 0) throw new Error("Expected one RoleInviteIssued");
  return event;
}

describe("the stored RoleInviteIssued v1", () => {
  // While v1 is the version the code writes. When the writer switches to v2, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.v).toBe(1);
    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads as issued", async () => {
    const fixture = readEventFixture("RoleInviteIssued", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    await world.record([event], recordedAt);

    // Written after the apply's events; alone in a fresh log it is the first.
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.load(made(roleInviteId(fixture.stream.id)))).model;
    const { positions, ...fields } = fixture.payload;
    expect(state).toEqual({ status: "issued", ...fields, target: { kind: "positions", positions }, taken: [] });
  });
});

it("generates the positions fixture through the v1 upcaster", () => {
  const first = readEventFixture("RoleInviteIssued", 1);
  const issuer = { kind: "person", id: "issuer" } as const;
  const current = parseEvent(RoleInvite, {
    ...first,
    assertedBy: issuer,
    payload: { ...first.payload, issuedBy: issuer },
  });
  expect(current.v).toBe(2);
  expect(eventFixture(current)).toEqual(current);
});

it("loads both issue versions and a group redemption from one log", async () => {
  const first = readEventFixture("RoleInviteIssued", 1);
  const second = readEventFixture("RoleInviteIssued", 2);
  const target = groupTarget;
  const group = { ...second, payload: { ...second.payload, target, uses: 1000 } };
  for (const [i, issue] of [first, second, group].entries()) {
    const id = made(roleInviteId(`invite-${i + 1}`));
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = issue;
    await world.record([{ ...event, stream: RoleInvite.stream(id) }], recordedAt);
    const state = (await world.load(id)).model.state;
    const { positions, ...fields } = first.payload;
    const expected = i === 0 ? { ...fields, target: { kind: "positions", positions } } : issue.payload;
    expect(state).toStrictEqual({ status: "issued", ...expected, taken: [] });
  }
  const redemption = readEventFixture("RoleInviteRedeemed", 1);
  const id = made(roleInviteId("invite-3"));
  await world.record([{ ...redemption, stream: RoleInvite.stream(id) }], redemption.recordedAt);
  expect((await world.load(id)).model.state).toMatchObject({ target, taken: [redemption.payload.position] });
});

const groupTarget = { kind: "group", group: "payments/builders", role: "worker", appliedIn: 2 };
function groupInvite() {
  const first = readEventFixture("RoleInviteIssued", 1);
  const { positions: _positions, ...fields } = first.payload;
  return { ...first, v: 2, payload: { ...fields, target: groupTarget } };
}
it("refuses live group redemption on the reader without taking a use", async () => {
  const event = groupInvite();
  await world.record([event], event.recordedAt);
  const before = await world.log();
  expect(
    await world.redeem(
      { commandId: command("try"), invite: made(roleInviteId(event.stream.id)) },
      { now: event.recordedAt, newId: () => "unused" },
    ),
  ).toEqual({ ok: false, error: { code: "role_invite_outdated" } });
  expect(await world.log()).toEqual(before);
});

it("checks the group key, team, role, version and uses", () => {
  const { payload, type, v } = groupInvite();
  const accepts = (change: object) =>
    RoleInvite.events.safeParse({ type, v, payload: { ...payload, ...change } }).success;
  expect(accepts({ target: { ...groupTarget, appliedIn: 1 } })).toBe(true);
  expect(accepts({ target: { kind: "positions", positions: ["one", "two"] }, uses: 2 })).toBe(true);
  expect(accepts({ target: { kind: "positions", positions: ["one", "two"] }, uses: 3 })).toBe(false);
  expect(accepts({ uses: Number.MAX_SAFE_INTEGER })).toBe(true);
  expect(accepts({ team: "payments/web", target: { ...groupTarget, group: "payments/web/builders" } })).toBe(true);
  expect(accepts({ positions: ["position-1"] })).toBe(false);
  for (const uses of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(accepts({ uses })).toBe(false);
  for (const change of [
    { role: "lead" },
    { group: "payments2/builders" },
    { group: "payments/web/builders" },
    { group: "payments/" },
    { group: "payments/bad.key" },
    { appliedIn: 0 },
    { appliedIn: 1.5 },
    { positions: [] },
  ])
    expect(accepts({ target: { ...groupTarget, ...change } })).toBe(false);
  expect(RoleInvite.events.safeParse({ type, v: 1, payload }).success).toBe(false);
  for (const positions of [[], ["one"], ["one", "one"]])
    expect(accepts({ target: { kind: "positions", positions } })).toBe(false);
});

it.each([false, true])("checks spent before expiry and expiry before group support (spent %s)", async (spent) => {
  const event = groupInvite();
  const expiresAt = made(instant(ISSUED_AT + 60_000));
  const spentEvent = readEventFixture("RoleInviteRedeemed", 1);
  await world.record(
    [{ ...event, payload: { ...event.payload, expiresAt, uses: 1 } }, ...(spent ? [spentEvent] : [])],
    event.recordedAt,
  );
  const before = await world.log();
  expect(
    await world.redeem(
      { commandId: command("attempt"), invite: made(roleInviteId(event.stream.id)) },
      { now: expiresAt, newId: () => "unused" },
    ),
  ).toEqual({ ok: false, error: { code: spent ? "role_invite_used" : "role_invite_expired" } });
  expect(await world.log()).toEqual(before);
});

it.each([false, true])("checks numbered positions before expiry and use (spent %s)", async (spent) => {
  const issue = readEventFixture("RoleInviteIssued", 1);
  const redemption = readEventFixture("RoleInviteRedeemed", 1);
  const expiresAt = made(instant(ISSUED_AT + 3_600_000));
  await world.record(
    [{ ...issue, payload: { ...issue.payload, expiresAt, uses: 1 } }, ...(spent ? [redemption] : [])],
    issue.recordedAt,
  );
  const invite = made(roleInviteId(issue.stream.id));
  const { model } = await world.load(invite);
  const attempt = { commandId: command("attempt"), invite, positions: [] };
  expect(() => model.redeem(attempt, [], { now: expiresAt, newId: () => "unused" })).toThrow(
    "names other positions than invite",
  );
});
