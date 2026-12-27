import { describe, expect, it } from "vitest";
import { positionId } from "../src/position-id/position-id.ts";
import type { Result } from "../src/result/result.ts";
import type { Telling, TellPeople } from "../src/tell-people/tell-people.ts";
import { instant } from "../src/time/time.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../src/topology-document/topology-names.ts";

/**
 * Tests any implementation of `TellPeople`, the plain default included. A
 * telling may come twice, from a run cut off after the host took it, so
 * every implementation must take one, as often as it is given, and the same
 * one again, without answering.
 */
export function describeTellPeopleContract(name: string, open: () => TellPeople): void {
  describe(`${name}: tell-people contract`, () => {
    it("takes a telling, and returns nothing", async () => {
      const tellPeople = open();

      expect(await tellPeople.tell(sampleTelling("build"))).toBeUndefined();
    });

    it("takes the same telling twice", async () => {
      const tellPeople = open();
      await tellPeople.tell(sampleTelling("build"));

      expect(await tellPeople.tell(sampleTelling("build"))).toBeUndefined();
    });

    it("takes tellings for several topologies given together", async () => {
      const tellPeople = open();

      const told = await Promise.all(["alpha", "beta"].map((topology) => tellPeople.tell(sampleTelling(topology))));

      expect(told).toEqual([undefined, undefined]);
    });
  });
}

/** A telling of one position in `topology`, as a host is given one, for a test of a host's telling. */
export function sampleTelling(topology: string): Telling {
  return {
    kind: "lapse",
    topology: parsed(topologyName(topology)),
    positions: [
      {
        position: parsed(positionId("position-1")),
        key: parsed(parsePositionKey("payments/lead")),
        team: parsed(parseTeamPath("payments")),
        role: parsed(roleName("lead")),
        generation: 1,
        present: false,
        unread: 2,
        unreadSince: parsed(instant(10_000)),
      },
    ],
    text: `In topology ${topology}, 1 position has no session asking for its mail.`,
  };
}

function parsed<T>(made: Result<T, { readonly code: string }>): T {
  if (!made.ok) throw new Error(`A test value does not parse: ${made.error.code}`);
  return made.value;
}
