import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { asFile, roles, trees } from "../../test-support/topology/arbitrary-topology.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { authoriseSend, type PositionParty, supervises } from "../authority/authority.ts";
import { buildCharter } from "../charter/charter.ts";
import { grantSet, type RoleInTeam } from "../grant-set/grant-set.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { positionId } from "../position-id/position-id.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import { addressingOf, drainingAddressingOf } from "./list-positions.ts";

// Given an applied topology and a session's position in it, when each of the
// topology's positions is judged for the session's list, then it is given
// exactly when the authority check would let the session send to it, and its
// addressing says which kind of send.

const party = (membership: RoleInTeam): PositionParty => ({
  kind: "position",
  topology: made(topologyName("build")),
  topologyVersion: 1,
  memberships: [membership],
});

describe("a session's list and the authority check, over any valid topology", () => {
  it("agree: a position other than the session's own is given exactly when a send of some kind to it is allowed, as `direct` when a directive is and as `message` when only an inform is; the session's own is given as `self`", () => {
    fc.assert(
      fc.property(trees, roles, fc.array(fc.nat(), { minLength: 1, maxLength: 4 }), (teams, declared, picks) => {
        const document = made(normaliseTopology({ topology: "build", teams: asFile(teams), roles: declared }));
        const source = { version: 1, document, grants: grantSet(document) };
        const positions = document.positions.map(({ team, role }, index) => ({
          position: made(positionId(`p${index}`)),
          team,
          role,
        }));
        const allowed = (from: RoleInTeam, to: RoleInTeam, kind: MessageKind): boolean =>
          authoriseSend(source, { sender: party(from), recipient: party(to), kind }).ok;
        for (const pick of picks) {
          const viewer = positions[pick % Math.max(positions.length, 1)];
          if (viewer === undefined) continue;
          const membership = { team: viewer.team, role: viewer.role };
          const charter = buildCharter(source, membership);
          for (const target of positions) {
            const addressing = addressingOf({ position: viewer.position, charter }, target);
            if (target.position === viewer.position) {
              expect(addressing).toBe("self");
              continue;
            }
            const direct = allowed(membership, target, "direct");
            const inform = allowed(membership, target, "inform");
            expect(addressing).toBe(direct ? "direct" : inform ? "message" : undefined);
          }
        }
      }),
    );
  }, 30_000);

  it("agree for a draining session: a position other than its own is given exactly when it supervises the session's and an inform to it is allowed, always as `message`, and its own is not given", () => {
    fc.assert(
      fc.property(trees, roles, fc.array(fc.nat(), { minLength: 1, maxLength: 4 }), (teams, declared, picks) => {
        const document = made(normaliseTopology({ topology: "build", teams: asFile(teams), roles: declared }));
        const source = { version: 1, document, grants: grantSet(document) };
        const positions = document.positions.map(({ team, role }, index) => ({
          position: made(positionId(`p${index}`)),
          team,
          role,
        }));
        for (const pick of picks) {
          const viewer = positions[pick % Math.max(positions.length, 1)];
          if (viewer === undefined) continue;
          const membership = { team: viewer.team, role: viewer.role };
          const charter = buildCharter(source, membership);
          for (const target of positions) {
            const addressing = drainingAddressingOf({ position: viewer.position, charter }, target);
            if (target.position === viewer.position) {
              expect(addressing).toBeUndefined();
              continue;
            }
            const supervisor = supervises(source, { supervisor: party(target), position: party(membership) });
            const inform = authoriseSend(source, {
              sender: party(membership),
              recipient: party(target),
              kind: "inform",
            }).ok;
            expect(addressing).toBe(supervisor && inform ? "message" : undefined);
          }
        }
      }),
    );
  }, 30_000);

  it("gives the session's own position as `self` even when no grant of its reaches its own role and team", () => {
    const document = made(
      normaliseTopology({
        topology: "build",
        teams: { payments: { solo: { role: "loner" } } },
        roles: { loner: { grants: [] } },
      }),
    );
    const source = { version: 1, document, grants: grantSet(document) };
    const [only] = document.positions;
    if (only === undefined) throw new Error("No position");
    const charter = buildCharter(source, { team: only.team, role: only.role });
    const self = made(positionId("p0"));

    expect(addressingOf({ position: self, charter }, { position: self, team: only.team, role: only.role })).toBe(
      "self",
    );
    expect(
      addressingOf({ position: self, charter }, { position: made(positionId("p1")), team: only.team, role: only.role }),
    ).toBeUndefined();
  });
});
