import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { roleInviteId } from "../../src/role-invite-id/role-invite-id.ts";
import { duration, instant } from "../../src/time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { command, made } from "../topology/topology-world.ts";
import { type RoleInviteWorld, roleInviteWorld } from "./role-invite-world.ts";

// The stored RoleInviteRedeemed v1, written by version 1 and reopened by
// every later one. It is written as the code writes it: by RedeemRoleInvite,
// ten minutes into an invite of one use for the workers of `payments`.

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
      lifetime: made(duration(3_600_000)),
      issuedBy: { kind: "person", id: "ada" },
    },
    { now: made(instant(ISSUED_AT)), newId: () => "invite-1" },
  );
  if (!issued.ok) throw new Error(`Expected an invite, got ${issued.error.code}`);
  const redeemed = await world.redeem(
    { commandId: command("redeem"), invite: issued.value.id },
    { now: made(instant(ISSUED_AT + 10 * 60_000)), newId: () => "unused" },
  );
  if (!redeemed.ok) throw new Error(`Expected a redemption, got ${redeemed.error.code}`);
  const [event, ...rest] = (await world.log()).filter((each) => each.type === "RoleInviteRedeemed");
  if (event === undefined || rest.length > 0) throw new Error("Expected one RoleInviteRedeemed");
  return event;
}

describe("the stored RoleInviteRedeemed v1", () => {
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the issue it follows: both append to a fresh log unchanged and load with its position taken", async () => {
    const issued = readEventFixture("RoleInviteIssued", 1);
    const fixture = readEventFixture("RoleInviteRedeemed", 1);
    for (const each of [issued, fixture]) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([event], recordedAt);
    }

    // Written after the apply's events and its issue; after its issue alone it is the second.
    expect(await world.log()).toEqual([
      { ...issued, sequence: 1 },
      { ...fixture, sequence: 2 },
    ]);
    const { state } = (await world.load(made(roleInviteId(fixture.stream.id)))).model;
    const { positions, ...fields } = issued.payload;
    expect(state).toEqual({
      status: "issued",
      ...fields,
      target: { kind: "positions", positions },
      taken: [fixture.payload.position],
    });
  });
});
