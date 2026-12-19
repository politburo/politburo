import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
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
  // While v1 is the version the code writes. When v2 arrives, this test moves
  // to the v2 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens: it appends to a fresh log unchanged and loads as issued", async () => {
    const fixture = readEventFixture("RoleInviteIssued", 1);
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    await world.record([event], recordedAt);

    // Written after the apply's events; alone in a fresh log it is the first.
    expect(await world.log()).toEqual([{ ...fixture, sequence: 1 }]);
    const { state } = (await world.load(made(roleInviteId(fixture.stream.id)))).model;
    expect(state).toEqual({ status: "issued", ...fixture.payload, taken: [] });
  });
});
