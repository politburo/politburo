import { describe, expect, it } from "vitest";
import { Position } from "../position/position.ts";
import {
  HARNESS_ID_MAX_LENGTH,
  HARNESS_VARIABLE_MAX_LENGTH,
  isHarnessId,
  standingInviteEvents,
} from "./standing-invite-events.ts";

// The schemas of the standing invite's events (#487): what each refuses, so
// that the model that decides them (#489) can only append what a load reads
// back.

const DAY = 24 * 3_600_000;

const roleCovers = {
  kind: "role",
  team: "payments",
  role: "worker",
  positions: ["position-1", "position-2", "position-3"],
  seats: 2,
  direct: "not_allowed",
};
const issued = {
  topology: "build",
  covers: roleCovers,
  expiresAt: 90 * DAY,
  issuedBy: { kind: "person", id: "ada" },
  replaces: [],
};
const redeemed = { position: "position-1", generation: 2 };

const issue = (payload: unknown) => standingInviteEvents.safeParse({ type: "StandingInviteIssued", v: 1, payload });
const redeem = (payload: unknown) => standingInviteEvents.safeParse({ type: "StandingInviteRedeemed", v: 1, payload });
const revoke = (payload: unknown) => standingInviteEvents.safeParse({ type: "StandingInviteRevoked", v: 1, payload });

describe("StandingInviteIssued v1", () => {
  it("reads an invite to a role that replaces none, and one to a position", () => {
    expect(issue(issued).success).toBe(true);
    expect(issue({ ...issued, covers: { kind: "position", position: "position-1", direct: "allowed" } }).success).toBe(
      true,
    );
  });

  it("refuses a key it does not know, at the top and in what it covers", () => {
    expect(issue({ ...issued, uses: 2 }).success).toBe(false);
    expect(issue({ ...issued, covers: { ...roleCovers, uses: 2 } }).success).toBe(false);
    expect(
      issue({ ...issued, covers: { kind: "position", position: "position-1", direct: "allowed", positions: [] } })
        .success,
    ).toBe(false);
  });

  it("refuses an invite with no list of replaced invites, since an empty one says it replaces none", () => {
    const { replaces: _replaces, ...without } = issued;

    expect(issue(without).success).toBe(false);
  });

  it("refuses a role cover with no seats, no positions, a missing seat count or direct grant, and a position named twice", () => {
    const { seats: _seats, ...noSeats } = roleCovers;
    const { direct: _direct, ...noDirect } = roleCovers;

    expect(issue({ ...issued, covers: noSeats }).success).toBe(false);
    expect(issue({ ...issued, covers: noDirect }).success).toBe(false);
    expect(issue({ ...issued, covers: { ...roleCovers, seats: 0 } }).success).toBe(false);
    expect(issue({ ...issued, covers: { ...roleCovers, seats: 1.5 } }).success).toBe(false);
    expect(issue({ ...issued, covers: { ...roleCovers, positions: [], seats: 1 } }).success).toBe(false);
    expect(issue({ ...issued, covers: { ...roleCovers, positions: ["position-1", "position-1"] } }).success).toBe(
      false,
    );
  });

  it("takes seats from one to the number of positions, and more than one only where a role that may direct was not allowed", () => {
    expect(issue({ ...issued, covers: { ...roleCovers, seats: 1 } }).success).toBe(true);
    expect(issue({ ...issued, covers: { ...roleCovers, seats: 3 } }).success).toBe(true);
    expect(issue({ ...issued, covers: { ...roleCovers, seats: 4 } }).success).toBe(false);
    expect(issue({ ...issued, covers: { ...roleCovers, seats: 1, direct: "allowed" } }).success).toBe(true);
    expect(issue({ ...issued, covers: { ...roleCovers, seats: 2, direct: "allowed" } }).success).toBe(false);
  });

  it("refuses an invite named twice in its chain", () => {
    expect(issue({ ...issued, replaces: ["standing-1", "standing-1"] }).success).toBe(false);
    expect(issue({ ...issued, replaces: ["standing-2", "standing-1"] }).success).toBe(true);
  });

  it("refuses a direct grant other than allowed or not allowed", () => {
    expect(issue({ ...issued, covers: { kind: "position", position: "position-1", direct: "yes" } }).success).toBe(
      false,
    );
    expect(
      issue({ ...issued, covers: { kind: "position", position: "position-1", direct: "not_allowed" } }).success,
    ).toBe(true);
  });
});

describe("StandingInviteRedeemed v1", () => {
  it("reads a join with no harness id that took a free seat, the optional keys absent", () => {
    expect(redeem(redeemed).success).toBe(true);
  });

  it("reads a harness id from any variable a shell can name, so a name the CLI stops reading still loads", () => {
    const from = (variable: string) => redeem({ ...redeemed, harness: { variable, id: "abc" } });

    for (const variable of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "POLITBURO_HARNESS_ID", "_A", "a1"]) {
      expect(from(variable).success).toBe(true);
    }
    for (const variable of ["", "1A", "A-B", "A B", "A=B", "\u00c9"]) {
      expect(from(variable).success).toBe(false);
    }
    expect(from("A".repeat(HARNESS_VARIABLE_MAX_LENGTH)).success).toBe(true);
    expect(from("A".repeat(HARNESS_VARIABLE_MAX_LENGTH + 1)).success).toBe(false);
  });

  it("reads a harness id at its longest and refuses one a character longer", () => {
    const at = (length: number) =>
      redeem({ ...redeemed, harness: { variable: "POLITBURO_HARNESS_ID", id: "a".repeat(length) } });

    expect(at(HARNESS_ID_MAX_LENGTH).success).toBe(true);
    expect(at(HARNESS_ID_MAX_LENGTH + 1).success).toBe(false);
    expect(at(0).success).toBe(false);
  });

  it("tells a client the harness ids report_in takes, by the event's own test (issue #521)", () => {
    for (const text of ["a", "a".repeat(HARNESS_ID_MAX_LENGTH), "a!~b"]) {
      expect(isHarnessId(text)).toBe(true);
    }
    for (const text of ["", "a".repeat(HARNESS_ID_MAX_LENGTH + 1), "a b", "a\tb", "ab\u00e9"]) {
      expect(isHarnessId(text)).toBe(false);
    }
  });

  it("refuses a harness id with a space or a character that is not visible", () => {
    const id = (text: string) => redeem({ ...redeemed, harness: { variable: "POLITBURO_HARNESS_ID", id: text } });

    expect(id("a b").success).toBe(false);
    expect(id("a\tb").success).toBe(false);
    expect(id("ab\u00e9").success).toBe(false);
    expect(id("a!~b").success).toBe(true);
  });

  it("reads a seat taken back from the session before the one bound, and refuses one from any other", () => {
    const back = (generation: number) =>
      redeem({ ...redeemed, generation: 3, replaced: { generation, lastHeardAt: DAY } });

    expect(back(2).success).toBe(true);
    expect(back(1).success).toBe(false);
    expect(back(3).success).toBe(false);
    expect(back(4).success).toBe(false);
  });

  it("reads a seat taken back from a session never heard from, with no instant of contact", () => {
    expect(redeem({ ...redeemed, replaced: { generation: 1 } }).success).toBe(true);
  });

  it("refuses a key it does not know, at the top and in its parts", () => {
    expect(redeem({ ...redeemed, invite: "standing-1" }).success).toBe(false);
    expect(redeem({ ...redeemed, replaced: { generation: 1, lastHeardAt: DAY, link: "x" } }).success).toBe(false);
    expect(redeem({ ...redeemed, harness: { variable: "CODEX_THREAD_ID", id: "a", proof: "x" } }).success).toBe(false);
  });
});

describe("StandingInviteRevoked v1", () => {
  it("reads a revoke an owner asked for and one by a replacement, and refuses a key it does not know", () => {
    expect(revoke({ revokedBy: { kind: "person", id: "ada" } }).success).toBe(true);
    expect(revoke({ revokedBy: { kind: "person", id: "ada" }, replacedBy: "standing-3" }).success).toBe(true);
    expect(revoke({ revokedBy: { kind: "person", id: "ada" }, reason: "x" }).success).toBe(false);
    expect(revoke({ revokedBy: { kind: "control_plane" } }).success).toBe(false);
  });
});

describe("SessionBound v4 and v3", () => {
  const bound = (v: number, kind: string) =>
    Position.events.safeParse({
      type: "SessionBound",
      v,
      payload: { generation: 1, boundBy: { kind, id: "standing-1" }, charterVersion: 1 },
    });

  it("reads a binding by a standing invite at version 4, and refuses one at version 3, which could name none", () => {
    expect(bound(4, "standing_invite").success).toBe(true);
    expect(bound(3, "standing_invite").success).toBe(false);
  });

  it("reads a version 3 binding by a role invite as version 4, every field copied", () => {
    const read = bound(3, "role_invite");

    expect(read.success && read.data).toEqual({
      type: "SessionBound",
      v: 4,
      payload: { generation: 1, boundBy: { kind: "role_invite", id: "standing-1" }, charterVersion: 1 },
    });
  });
});

describe("StandingInviteIssued v2", () => {
  const group = {
    kind: "group",
    group: "payments/api/workers",
    role: "worker",
    appliedIn: 2,
    seats: 2,
    direct: "not_allowed",
  };
  function read(covers: unknown, v = 2) {
    return standingInviteEvents.safeParse({
      type: "StandingInviteIssued",
      v,
      payload: { ...issued, covers, replaces: ["old", "first"] },
    });
  }
  it.each([roleCovers, { kind: "position", position: "position-1", direct: "allowed" }])(
    "keeps the v1 $kind cover and chain unchanged",
    (covers) => {
      for (const v of [1, 2])
        expect(read(covers, v).data).toStrictEqual({
          type: "StandingInviteIssued",
          v: 2,
          payload: { ...issued, covers, replaces: ["old", "first"] },
        });
    },
  );
  it("reads a group only at v2, with one seat when allowed to direct", () => {
    expect(read(group, 1).success).toBe(false);
    for (const covers of [group, { ...group, seats: 100, appliedIn: 1 }, { ...group, seats: 1, direct: "allowed" }]) {
      expect(read(covers).data).toStrictEqual({
        type: "StandingInviteIssued",
        v: 2,
        payload: { ...issued, covers, replaces: ["old", "first"] },
      });
    }
  });
  it("requires each field of a group and a chain of distinct invite ids", () => {
    for (const key of Object.keys(group)) {
      expect(read(Object.fromEntries(Object.entries(group).filter(([name]) => name !== key))).success).toBe(false);
    }
    for (const replaces of [undefined, ["same", "same"]]) {
      expect(
        standingInviteEvents.safeParse({
          type: "StandingInviteIssued",
          v: 2,
          payload: { ...issued, covers: group, replaces },
        }).success,
      ).toBe(false);
    }
  });
  it.each([
    { group: "workers" },
    { group: "payments/api/workers.blue" },
    { role: "bad/name" },
    { appliedIn: 0 },
    { appliedIn: 1.5 },
    { seats: 0 },
    { seats: 101 },
    { seats: 1.5 },
    { direct: "allowed" },
    { direct: "maybe" },
    { positions: [] },
    { team: "payments/api" },
  ])("refuses malformed group %j", (change) => {
    expect(read({ ...group, ...change }).success).toBe(false);
  });
});
