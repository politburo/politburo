import { describe, expect, it } from "vitest";
import { parsePlainJsonObject } from "../src/json/plain-json.ts";
import { positionId } from "../src/position-id/position-id.ts";
import {
  type Providers,
  WAKE_ANSWER_WAIT,
  type WakeAnswer,
  type WakeTarget,
  wakeMethod,
  wakeRequestId,
} from "../src/providers/providers.ts";
import {
  positionKey,
  positionName,
  positionSegments,
  roleName,
  teamName,
  teamPath,
  topologyName,
} from "../src/topology-document/topology-names.ts";
import { unreachable } from "../src/unreachable/unreachable.ts";

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("test values did not parse");
  return result.value;
}

const TEAM = teamPath(undefined, parsed(teamName("payments")));
const [SEGMENT] = positionSegments(parsed(positionName("worker")), undefined);
if (SEGMENT === undefined) throw new Error("test values did not parse");

/** A target any host can be asked about: a position of one team, its first binding's asks lapsed. */
export const CONTRACT_TARGET: WakeTarget = {
  position: parsed(positionId("position-1")),
  topology: parsed(topologyName("build")),
  key: positionKey(TEAM, SEGMENT),
  team: TEAM,
  role: parsed(roleName("worker")),
  generation: 1,
};

/**
 * Tests any implementation of `Providers`, the plain default included. Which
 * methods a host offers is its own choice, so the contract asks only that
 * `offers` answers a list of methods as plain JSON, that a request for a
 * method it offered answers one of the known answers as plain JSON, and that
 * the signal `within` gives has not aborted when it is given, so the core's
 * bound starts with the call.
 */
export function describeProvidersContract(name: string, open: () => Providers): void {
  describe(`${name}: providers contract`, () => {
    it("offers a list of methods for a target, in plain JSON", async () => {
      const methods = await open().offers(CONTRACT_TARGET);

      expect(methods.every((method) => wakeMethod(method).ok)).toBe(true);
      expect(parsePlainJsonObject({ methods })).toEqual({ ok: true, value: { methods } });
    });

    it("answers a request for each method it offers with a known answer, in plain JSON", async () => {
      const providers = open();
      const methods = await providers.offers(CONTRACT_TARGET);

      for (const [index, method] of methods.entries()) {
        const answer = await providers.request({
          ...CONTRACT_TARGET,
          request: parsed(wakeRequestId(`request-${index + 1}`)),
          method,
        });

        expect(kindOf(answer)).toMatch(/^(accepted|not_applicable|rejected)$/);
        expect(parsePlainJsonObject(answer)).toEqual({ ok: true, value: answer });
      }
    });

    it("gives a signal for the wait that has not aborted when it is given", () => {
      const signal = open().within(WAKE_ANSWER_WAIT);

      expect(signal.aborted).toBe(false);
    });
  });
}

function kindOf(answer: WakeAnswer): string {
  switch (answer.kind) {
    case "accepted":
    case "not_applicable":
    case "rejected":
      return answer.kind;
    default:
      return unreachable(answer);
  }
}
