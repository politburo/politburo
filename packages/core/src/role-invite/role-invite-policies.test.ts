import { describe, expect, it } from "vitest";
import { at, command, made } from "../../test-support/topology/topology-world.ts";
import type { StoredEvent } from "../event/event.ts";
import type { ModelLoader } from "../handler/handler.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import type { RoleInviteIssued } from "./role-invite.ts";
import { bindInvitedSession, createInvitedPosition } from "./role-invite-policies.ts";

// The policy on its own, for what a redemption through `handle` cannot reach:
// an event of the invite's that leads to nothing. Only the redeeming handler
// names the policy, and its decision appends a redemption alone.

const NO_LOADS: ModelLoader = {
  load: () => {
    throw new Error("The policy loaded a model for an event that leads to nothing");
  },
  readIndex: () => {
    throw new Error("The policy read an index");
  },
};

const ISSUED: StoredEvent<RoleInviteIssued> = {
  type: "RoleInviteIssued",
  v: 2,
  stream: { kind: "role-invite", id: "invite-1" },
  streamVersion: 1,
  sequence: 2,
  assertedBy: { kind: "person", id: "ada" },
  occurredAt: made(instant(800)),
  recordedAt: made(instant(800)),
  commandId: command("issue"),
  payload: {
    topology: made(topologyName("build")),
    team: made(parseTeamPath("payments")),
    role: made(roleName("worker")),
    uses: 1,
    expiresAt: made(instant(800 + 3_600_000)),
    issuedBy: { kind: "person", id: "ada" },
    target: { kind: "positions", positions: [made(positionId("position-1"))] },
  },
};

describe("the policies on an issued invite", () => {
  it("does not ask for a creation on issue", async () => {
    const policy = createInvitedPosition(() => {
      throw new Error("An issue cannot open a position");
    });
    expect(policy.streams(ISSUED)).toEqual({ reads: [], writes: [] });
    expect(await policy.decide(NO_LOADS, ISSUED, at(900))).toEqual({ ok: true, value: [] });
  });

  it("declares no streams and decides no events, loading nothing", async () => {
    expect(bindInvitedSession.streams(ISSUED)).toEqual({ reads: [], writes: [] });
    expect(await bindInvitedSession.decide(NO_LOADS, ISSUED, at(900))).toEqual({ ok: true, value: [] });
  });
});
