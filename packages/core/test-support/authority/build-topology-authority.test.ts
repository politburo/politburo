import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  type AuthoritySource,
  authoriseSend,
  type PersonParty,
  type PositionParty,
} from "../../src/authority/authority.ts";
import type { Grant } from "../../src/grant-set/grant-set.ts";
import type { MessageKind } from "../../src/message-kind/message-kind.ts";
import { err, ok } from "../../src/result/result.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";

// Given this project's own topology file applied, when a send between two of
// its positions is checked against the recorded grant set, then the stamp, or
// the refusal once the grant that allowed it is removed. The parties are read
// from the positions the apply created, and a person's roles from the
// topology's role bindings, as Delivery will read them.

const FILE = new URL("../../../../topology/build.yaml", import.meta.url);

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

/** A person as a sender, with the roles the topology's loaded bindings give them. */
async function person(id: string): Promise<PersonParty> {
  const topology = made(topologyName("build"));
  const { state } = (await world.loadRoleBindings(topology)).model;
  const roles =
    state.status === "bound" ? state.bindings.filter((each) => each.person === id).map(({ role }) => role) : [];
  return { kind: "person", topology, person: id, roles };
}

/** The applied topology, four named parties and a way to reach every recipient. */
async function build(): Promise<{
  readonly source: AuthoritySource;
  readonly recipients: () => AsyncIterable<PositionParty>;
  readonly builder: PositionParty;
  readonly otherBuilder: PositionParty;
  readonly lead: PositionParty;
  readonly reviewer: PositionParty;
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
  const party = async (key: string): Promise<PositionParty> => {
    const entry = state.positions.find((each) => each.key === key);
    if (entry === undefined) throw new Error(`Expected position ${key}`);
    const position = (await world.loadPosition(entry.id)).model.state;
    if (position.status === "absent") throw new Error(`Expected ${key} to be created`);
    const { topology, topologyVersion, role, team } = position;
    return { kind: "position", topology, topologyVersion, memberships: [{ role, team }] };
  };
  return {
    source: state,
    async *recipients() {
      for (const { key } of state.positions) yield await party(key);
    },
    builder: await party("politburo/builders-1"),
    otherBuilder: await party("politburo/builders-2"),
    lead: await party("politburo/lead"),
    reviewer: await party("politburo/reviewer"),
  };
}

const grantKindOf = (kind: MessageKind) => (kind === "direct" ? "direct" : "message");

describe("sends in this project's topology, topology/build.yaml", () => {
  // Each grant that allows a send, a send it allows, and the role whose grant of that kind is removed.
  type Party = "lead" | "builder" | "reviewer";
  const sends: readonly (readonly [string, Party, Party, MessageKind])[] = [
    ["the lead's direct grant over its team", "lead", "builder", "direct"],
    ["the lead's message grant over its team", "lead", "builder", "inform"],
    ["a builder's message grant to the lead", "builder", "lead", "inform"],
    ["the lead's direct grant over its team, sent to the reviewer", "lead", "reviewer", "direct"],
    ["the worker role's message grant to the lead, sent by the reviewer", "reviewer", "lead", "inform"],
  ];

  it.each(sends)("allows a send by %s, and refuses it once that grant is removed", async (_, from, to, kind) => {
    const parties = await build();
    const grantKind = grantKindOf(kind);
    const sender = parties[from];
    const send = { sender, recipient: parties[to], kind };
    const role = from === "lead" ? "lead" : "worker";

    expect(authoriseSend(parties.source, send)).toEqual(
      ok({
        actedAs: "position",
        topology: "build",
        topologyVersion: 1,
        membership: { role, team: "politburo" },
        grantKind,
      }),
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
    const { source, lead, builder, otherBuilder, reviewer } = await build();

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
    // The reviewer is a worker as the builders are, so it messages no builder, and none messages it.
    expect(authoriseSend(source, { sender: reviewer, recipient: builder, kind: "inform" })).toEqual(
      err({ code: "send_not_authorised", grantKind: "message" }),
    );
    expect(authoriseSend(source, { sender: builder, recipient: reviewer, kind: "inform" })).toEqual(
      err({ code: "send_not_authorised", grantKind: "message" }),
    );
  });
});

describe("people in this project's topology", () => {
  const owners = { kind: "person_role", topology: made(topologyName("build")), role: "owner" } as const;

  it("lets the person who applied it, its first owner, direct and inform every position", async () => {
    const { source, recipients } = await build();
    const owner = await person("owner");

    expect(owner.roles).toEqual(["owner"]);
    for await (const recipient of recipients()) {
      for (const kind of ["direct", "inform"] as const) {
        expect(authoriseSend(source, { sender: owner, recipient, kind })).toEqual(
          ok({
            actedAs: "person",
            topology: "build",
            topologyVersion: 1,
            person: "owner",
            role: "owner",
            grantKind: grantKindOf(kind),
          }),
        );
      }
    }
  });

  it("refuses every send from a person bound to no role", async () => {
    const { source, lead } = await build();
    const stranger = await person("stranger");

    expect(stranger.roles).toEqual([]);
    expect(authoriseSend(source, { sender: stranger, recipient: lead, kind: "inform" })).toEqual(
      err({ code: "send_not_authorised", grantKind: "message" }),
    );
  });

  it("lets the lead, a builder and the reviewer message the owners, and none of them direct them", async () => {
    const { source, lead, builder, reviewer } = await build();

    for (const sender of [lead, builder, reviewer]) {
      expect(authoriseSend(source, { sender, recipient: owners, kind: "inform" }).ok).toBe(true);
      expect(authoriseSend(source, { sender, recipient: owners, kind: "direct" })).toEqual(
        err({ code: "send_not_authorised", grantKind: "direct" }),
      );
    }
  });
});
