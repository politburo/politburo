import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { firstOwnerBound } from "../../test-support/topology/topology-world.ts";
import { commandId } from "../event/event.ts";
import { recordOutcome } from "../handler/command-outcome.ts";
import { storedCommandId } from "../http-caller/http-caller.ts";
import { appliedTopologyAnswer } from "./http-operations.ts";

// Given an apply whose outcome was stored while the code wrote
// `TopologyApplied` version 4, when its owner sends the same command id
// again over HTTP, then the stored outcome is replayed as it was answered
// then, read through the upcaster, and nothing is appended: the ruling on
// issue #297 asks for this test at each version bump of an event a command
// stores (change 4, version 5).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const GIVEN_ID = "apply-at-version-4";

describe("a retry of an apply stored at TopologyApplied version 4", () => {
  it("replays its outcome through the upcaster, appending nothing", async () => {
    const fixture = readEventFixture("TopologyApplied", 4);
    const given = commandId(GIVEN_ID);
    if (!given.ok) throw new Error(given.error.code);
    const stored = commandId(
      await storedCommandId({ operation: "apply_topology", owner: { kind: "person", id: "ada" }, given: given.value }),
    );
    if (!stored.ok) throw new Error(stored.error.code);
    // The apply's own event under the command id the route scopes, and the
    // command's outcome naming it. A real first apply's outcome also covers
    // the events its policies wrote, the positions created and the owner
    // bound; they are left out, since a first apply retires nothing, so none
    // of them changes the answer. The owner's binding is given apart, after
    // the outcome, since a retry asks again whether ada is an owner (#408). The request does not send
    // `politburo-charter: reads`, so the answer shows no `terminated` or
    // `unreturned`, as for a CLI up to 0.5.0.
    await world.core(async (loaded, host) =>
      host.storage.transaction(async (tx) => {
        const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
        const appended = await loaded.appendEvents(tx, {
          stream: event.stream,
          expectedVersion: 0,
          recordedAt,
          events: [{ ...event, commandId: stored.value }],
        });
        if (!appended.ok) throw new Error(appended.error.code);
        await recordOutcome(tx, {
          commandId: stored.value,
          commandName: "ApplyTopology",
          outcome: { kind: "events", first: 1, last: 1 },
          recordedAt,
        });
        const owner = firstOwnerBound("ada", fixture.stream.id);
        const bound = await loaded.appendEvents(tx, {
          stream: owner.stream,
          expectedVersion: 0,
          recordedAt,
          events: [owner],
        });
        if (!bound.ok) throw new Error(bound.error.code);
      }),
    );
    const before = await world.log();
    expect(before.map(({ type, v }) => [type, v])).toEqual([
      ["TopologyApplied", 4],
      ["RoleBound", 1],
    ]);

    const answer = await world.post(
      "apply_topology",
      { commandId: GIVEN_ID, topology: fixture.stream.id, baseVersion: 0, document: fixture.payload.document },
      { person: "ada-credential", now: 20_000 },
    );

    expect(answer.status).toBe(200);
    const replayed = appliedTopologyAnswer.parse(resultOf(answer));
    const { payload } = fixture;
    if (!("positions" in payload) || !Array.isArray(payload.positions))
      throw new Error("The version 4 fixture records no positions");
    expect(replayed).toEqual({
      topology: fixture.stream.id,
      version: payload.version,
      positions: payload.positions,
    });
    expect(await world.log()).toEqual(before);
  });
});
