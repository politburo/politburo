import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type AuthoritySource, authoriseSend, type SendParty } from "../../src/authority/authority.ts";
import type { Grant } from "../../src/grant-set/grant-set.ts";
import type { MessageKind } from "../../src/message-kind/message-kind.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { err, ok } from "../../src/result/result.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// Given this project's own topology file applied, when a send between two of
// its positions is checked against the recorded grant set, then the stamp, or
// the refusal once the grant that allowed it is removed. The parties are read
// from the positions the apply created, as Delivery will read them.

const FILE = new URL("../../../../topology/build.yaml", import.meta.url);

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

/** The applied topology and two of its positions: the first builder and the lead. */
async function build(): Promise<{
  readonly source: AuthoritySource;
  readonly builder: SendParty;
  readonly otherBuilder: SendParty;
  readonly lead: SendParty;
}> {
  const name = made(topologyName("build"));
  await world.when(
    {
      commandId: command("apply"),
      topology: name,
      baseVersion: 0,
      document: parse(readFileSync(FILE, "utf8")),
      appliedBy: { kind: "person", id: "owner" },
    },
    at(5_000),
  );
  const { state } = (await world.load(name)).model;
  if (state.status !== "applied") throw new Error("Expected the topology to be applied");
  const party = async (id: string): Promise<SendParty> => {
    const position = (await world.loadPosition(made(positionId(id)))).model.state;
    if (position.status === "absent") throw new Error(`Expected ${id} to be created`);
    const { topology, topologyVersion, role, team } = position;
    return { topology, topologyVersion, memberships: [{ role, team }] };
  };
  // position-1 to position-3 are the builders and position-4 the lead, in the document's order of keys.
  return {
    source: state,
    builder: await party("position-1"),
    otherBuilder: await party("position-2"),
    lead: await party("position-4"),
  };
}

const grantKindOf = (kind: MessageKind) => (kind === "direct" ? "direct" : "message");

describe("sends in this project's topology, topology/build.yaml", () => {
  // Each grant that allows a send, a send it allows, and the role whose grant of that kind is removed.
  const sends: readonly (readonly [string, "lead" | "builder", "lead" | "builder", MessageKind])[] = [
    ["the lead's direct grant over its team", "lead", "builder", "direct"],
    ["the lead's message grant over its team", "lead", "builder", "inform"],
    ["a builder's message grant to the lead", "builder", "lead", "inform"],
  ];

  it.each(sends)("allows a send by %s, and refuses it once that grant is removed", async (_, from, to, kind) => {
    const parties = await build();
    const grantKind = grantKindOf(kind);
    const sender = parties[from];
    const send = { sender, recipient: parties[to], kind };
    const role = from === "lead" ? "lead" : "worker";

    expect(authoriseSend(parties.source, send)).toEqual(
      ok({ topology: "build", topologyVersion: 1, membership: { role, team: "politburo" }, grantKind }),
    );
    const removed = (grant: Grant) => grant.kind === grantKind && grant.holder.role === role;
    const grants = parties.source.grants.filter((grant) => !removed(grant));
    expect(grants).toHaveLength(parties.source.grants.length - 1);
    expect(authoriseSend({ ...parties.source, grants }, send)).toEqual(err({ code: "send_not_authorised", grantKind }));
  });

  it("covers every grant that allows a send; the read_threads grants allow none", async () => {
    const { source, lead, builder } = await build();

    expect(
      source.grants.filter((grant) => grant.kind !== "read_threads").map((grant) => [grant.holder.role, grant.kind]),
    ).toEqual([
      ["lead", "direct"],
      ["lead", "message"],
      ["worker", "message"],
    ]);
    const reading = { ...source, grants: source.grants.filter((grant) => grant.kind === "read_threads") };
    for (const kind of ["direct", "inform"] as const) {
      expect(authoriseSend(reading, { sender: lead, recipient: builder, kind }).ok).toBe(false);
      expect(authoriseSend(reading, { sender: builder, recipient: lead, kind }).ok).toBe(false);
    }
  });

  it("lets the lead direct itself, and no builder direct anyone or message another builder", async () => {
    const { source, lead, builder, otherBuilder } = await build();

    expect(authoriseSend(source, { sender: lead, recipient: lead, kind: "direct" }).ok).toBe(true);
    expect(authoriseSend(source, { sender: builder, recipient: lead, kind: "direct" })).toEqual(
      err({ code: "send_not_authorised", grantKind: "direct" }),
    );
    expect(authoriseSend(source, { sender: builder, recipient: otherBuilder, kind: "direct" })).toEqual(
      err({ code: "send_not_authorised", grantKind: "direct" }),
    );
    expect(authoriseSend(source, { sender: builder, recipient: otherBuilder, kind: "inform" })).toEqual(
      err({ code: "send_not_authorised", grantKind: "message" }),
    );
  });
});
