import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { asFile, heldRoles, roles, trees } from "../../test-support/topology/arbitrary-topology.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { buildCharter, type Charter } from "../charter/charter.ts";
import { type Grant, grantSet, type RoleInTeam } from "../grant-set/grant-set.ts";
import type { JsonObject } from "../json/json.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { err, ok } from "../result/result.ts";
import type { PersonRole } from "../role-bindings/role-bindings.ts";
import { type NormalisedTopology, normaliseTopology } from "../topology-document/topology-document.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import {
  type AuthoritySource,
  type AuthorityStamp,
  authoriseSend,
  grantedByPath,
  grantStands,
  type PersonParty,
  type PersonRoleParty,
  type PositionParty,
  type Recipient,
  reliedGrant,
  type Send,
  type Sender,
  supervises,
} from "./authority.ts";

// Given an applied topology's grant set, a sender, a recipient and a message
// kind, when the send is checked, then the stamp it relied on or the refusal.

type Source = AuthoritySource & { readonly document: NormalisedTopology };

function applied(
  teams: unknown,
  { roles, version = 1 }: { readonly roles?: unknown; readonly version?: number } = {},
): Source {
  const value = roles === undefined ? { topology: "build", teams } : { topology: "build", teams, roles };
  const document = made(normaliseTopology(value));
  return { version, document, grants: grantSet(document) };
}

function member(role: string, team: string): RoleInTeam {
  return { role: made(roleName(role)), team: made(parseTeamPath(team)) };
}

function party(
  memberships: readonly RoleInTeam[],
  { topology = "build", version = 1 }: { readonly topology?: string; readonly version?: number } = {},
): PositionParty {
  return { kind: "position", topology: made(topologyName(topology)), topologyVersion: version, memberships };
}

/** A person who holds `roles` in a topology, "build" unless told otherwise. */
function person(
  roles: readonly PersonRole[],
  { topology = "build", id = "sender" }: { readonly topology?: string; readonly id?: string } = {},
): PersonParty {
  return { kind: "person", topology: made(topologyName(topology)), person: id, roles };
}

/** The owners of a topology, "build" unless told otherwise, as a recipient. */
function owners(topology = "build"): PersonRoleParty {
  return { kind: "person_role", topology: made(topologyName(topology)), role: "owner" };
}

/** The stamp of a send by `id` as an owner of "build" at version 1. */
function asOwner(grantKind: "direct" | "message", id = "sender") {
  return asPerson(grantKind, "owner", id);
}

function asPerson(grantKind: "direct" | "message", role: PersonRole, id = "sender") {
  return ok({ actedAs: "person", topology: "build", topologyVersion: 1, person: id, role, grantKind });
}

/** The stamp of a send by a position under `membership` in "build" at version 1. */
function asPosition(membership: RoleInTeam, grantKind: "direct" | "message") {
  return ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership, grantKind });
}

/** A send between two single memberships of the topology "build" at version 1. */
function send({
  from,
  to,
  kind,
}: {
  readonly from: RoleInTeam;
  readonly to: RoleInTeam;
  readonly kind: MessageKind;
}): Send {
  return { sender: party([from]), recipient: party([to]), kind };
}

function without(source: Source, drop: (grant: Grant) => boolean): Source {
  return { ...source, grants: source.grants.filter((grant) => !drop(grant)) };
}

const refused = (grantKind: "direct" | "message") => err({ code: "send_not_authorised", grantKind });

describe("a send", () => {
  // a holds a lead and two workers, and a/b below it holds a worker.
  const teams = {
    a: { lead: { role: "lead" }, w: { role: "worker", count: 2 }, teams: { b: { w: { role: "worker" } } } },
  };

  it("is allowed with a stamp naming the topology, its version, the sender's membership and the grant used", () => {
    const source = applied(teams, { version: 3 });
    const lead = member("lead", "a");
    const worker = member("worker", "a/b");

    expect(
      authoriseSend(source, {
        sender: party([lead], { version: 3 }),
        recipient: party([worker], { version: 3 }),
        kind: "direct",
      }),
    ).toEqual(
      ok({
        actedAs: "position",
        topology: "build",
        topologyVersion: 3,
        membership: { role: "lead", team: "a" },
        grantKind: "direct",
      }),
    );
  });

  it("needs a direct grant for a direct message, and a message grant does not do", () => {
    const declared = { lead: { grants: [{ may: "message", over: "team" }] } };
    const source = applied(teams, { roles: declared });
    const lead = member("lead", "a");
    const worker = member("worker", "a");

    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "direct" }))).toEqual(refused("direct"));
    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "inform" }))).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: lead, grantKind: "message" }),
    );
  });

  it("needs a message grant for an inform, and a direct grant does not do", () => {
    const declared = { lead: { grants: [{ may: "direct", over: "team" }] } };
    const source = applied(teams, { roles: declared });
    const lead = member("lead", "a");
    const worker = member("worker", "a");

    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "inform" }))).toEqual(refused("message"));
    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "direct" }))).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: lead, grantKind: "direct" }),
    );
  });

  it("is allowed by no read_threads grant, of either kind", () => {
    const declared = { lead: { grants: [{ may: "read_threads", over: "topology" }] } };
    const source = applied(teams, { roles: declared });

    expect(
      authoriseSend(source, send({ from: member("lead", "a"), to: member("worker", "a"), kind: "direct" })),
    ).toEqual(refused("direct"));
    expect(
      authoriseSend(source, send({ from: member("lead", "a"), to: member("worker", "a"), kind: "inform" })),
    ).toEqual(refused("message"));
  });

  it("is allowed only by a grant the sender's own role holds in its own team", () => {
    // Only x in a holds a grant. y holds no grant in a, and no x sits in a/b.
    const declared = { x: { grants: [{ may: "message", over: "topology" }] }, y: { grants: [] } };
    const source = applied(
      { a: { x: { role: "x" }, y: { role: "y" }, teams: { b: { y: { role: "y" } } } } },
      { roles: declared },
    );
    const recipient = member("y", "a/b");

    expect(authoriseSend(source, send({ from: member("x", "a"), to: recipient, kind: "inform" })).ok).toBe(true);
    expect(authoriseSend(source, send({ from: member("y", "a"), to: recipient, kind: "inform" }))).toEqual(
      refused("message"),
    );
    expect(authoriseSend(source, send({ from: member("x", "a/b"), to: recipient, kind: "inform" }))).toEqual(
      refused("message"),
    );
  });

  it("is refused to a recipient its sender's grant does not reach, by team or by role", () => {
    // A worker's grant messages the lead of its own team only.
    const source = applied(teams);

    expect(
      authoriseSend(source, send({ from: member("worker", "a/b"), to: member("lead", "a"), kind: "inform" })),
    ).toEqual(refused("message"));
    expect(
      authoriseSend(source, send({ from: member("worker", "a"), to: member("worker", "a"), kind: "inform" })),
    ).toEqual(refused("message"));
  });

  it("is allowed to the sender's own role in its own team, with no case of its own", () => {
    const source = applied(teams);
    const lead = member("lead", "a");

    expect(authoriseSend(source, send({ from: lead, to: lead, kind: "direct" }))).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: lead, grantKind: "direct" }),
    );
  });

  it("is allowed when the sender's grant reaches any one of the recipient's memberships", () => {
    const source = applied(teams);
    const worker = member("worker", "a");

    const reached: Send = {
      sender: party([worker]),
      recipient: party([member("worker", "a"), member("lead", "a")]),
      kind: "inform",
    };
    const unreached: Send = { ...reached, recipient: party([member("worker", "a"), member("worker", "a/b")]) };

    expect(authoriseSend(source, reached)).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: worker, grantKind: "message" }),
    );
    expect(authoriseSend(source, unreached)).toEqual(refused("message"));
  });

  it("is allowed when any one of the sender's memberships holds the grant, and names the first that does", () => {
    const source = applied(teams);
    const worker = member("worker", "a");
    const lead = member("lead", "a");
    const recipient = party([member("worker", "a/b")]);

    expect(authoriseSend(source, { sender: party([worker, lead]), recipient, kind: "direct" })).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: lead, grantKind: "direct" }),
    );
    // a's worker and lead both message a's lead: the first in the list is named.
    const both = party([member("lead", "a")]);
    expect(authoriseSend(source, { sender: party([worker, lead]), recipient: both, kind: "inform" })).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: worker, grantKind: "message" }),
    );
    expect(authoriseSend(source, { sender: party([lead, worker]), recipient: both, kind: "inform" })).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: lead, grantKind: "message" }),
    );
  });

  it("is refused from a sender with no membership, and to a recipient with none", () => {
    const source = applied(teams);
    const lead = member("lead", "a");

    expect(authoriseSend(source, { sender: party([]), recipient: party([lead]), kind: "inform" })).toEqual(
      refused("message"),
    );
    expect(authoriseSend(source, { sender: party([lead]), recipient: party([]), kind: "direct" })).toEqual(
      refused("direct"),
    );
  });

  it("is refused to a recipient in another topology, even one holding a role and team the grant reaches", () => {
    const source = applied(teams);
    const lead = member("lead", "a");

    expect(
      authoriseSend(source, {
        sender: party([lead]),
        recipient: party([member("worker", "a")], { topology: "prod" }),
        kind: "direct",
      }),
    ).toEqual(refused("direct"));
    // A recipient in another topology is refused before its version is read.
    expect(
      authoriseSend(source, {
        sender: party([lead]),
        recipient: party([member("worker", "a")], { topology: "prod", version: 7 }),
        kind: "inform",
      }),
    ).toEqual(refused("message"));
  });

  it("throws when the grant set is not of the sender's topology, or not at the version either party belongs to", () => {
    const source = applied(teams);
    const lead = party([member("lead", "a")]);
    const worker = party([member("worker", "a")]);

    expect(() =>
      authoriseSend(source, {
        sender: party([member("lead", "a")], { topology: "prod" }),
        recipient: worker,
        kind: "direct",
      }),
    ).toThrow("for a sender in prod version 1");
    expect(() =>
      authoriseSend(source, {
        sender: party([member("lead", "a")], { version: 2 }),
        recipient: worker,
        kind: "direct",
      }),
    ).toThrow("for a sender in build version 2");
    expect(() =>
      authoriseSend(source, {
        sender: lead,
        recipient: party([member("worker", "a")], { version: 2 }),
        kind: "direct",
      }),
    ).toThrow("for a recipient at version 2");
  });

  it("is the same answer whatever the order of the grant set's entries", () => {
    const source = applied(teams);
    const reversed = { ...source, grants: [...source.grants].reverse() };
    const checked = send({ from: member("lead", "a"), to: member("worker", "a/b"), kind: "inform" });

    expect(authoriseSend(reversed, checked)).toEqual(authoriseSend(source, checked));
  });
});

describe("the check, to the compiler", () => {
  it("takes only the grant set and the send, so it has nothing to record through", () => {
    expectTypeOf<Parameters<typeof authoriseSend>>().toEqualTypeOf<[AuthoritySource, Send]>();
  });

  it("gives a stamp that is plain JSON, so Delivery can record it on a message", () => {
    expectTypeOf<AuthorityStamp>().toExtend<JsonObject>();
  });
});

describe("the design's authority example", () => {
  // The lead directs only the supervisor; the supervisor directs only the
  // workers; the lead may read the workers' threads and inform them.
  const declared = {
    lead: {
      grants: [
        { may: "direct", over: "team", to: ["supervisor"] },
        { may: "message", over: "team" },
        { may: "read_threads", over: "team" },
      ],
    },
    supervisor: {
      grants: [
        { may: "direct", over: "team", to: ["worker"] },
        { may: "message", over: "team" },
      ],
    },
    worker: { grants: [{ may: "message", over: "team", to: ["supervisor"] }] },
  };
  const source = applied(
    { app: { lead: { role: "lead" }, supervisor: { role: "supervisor" }, workers: { role: "worker", count: 3 } } },
    { roles: declared },
  );
  const lead = member("lead", "app");
  const supervisor = member("supervisor", "app");
  const worker = member("worker", "app");

  // Each grant that allows a send, a send it allows, and the grant to remove.
  const sends: readonly (readonly [string, RoleInTeam, RoleInTeam, MessageKind])[] = [
    ["the lead's direct grant over the supervisor", lead, supervisor, "direct"],
    ["the lead's message grant over the team", lead, worker, "inform"],
    ["the supervisor's direct grant over the workers", supervisor, worker, "direct"],
    ["the supervisor's message grant over the team", supervisor, lead, "inform"],
    ["the worker's message grant to the supervisor", worker, supervisor, "inform"],
  ];
  const kindOf = (kind: MessageKind) => (kind === "direct" ? "direct" : "message");

  it.each(sends)("allows a send by %s, and refuses it once that grant is removed", (_, sender, recipient, kind) => {
    const grantKind = kindOf(kind);

    expect(authoriseSend(source, send({ from: sender, to: recipient, kind }))).toEqual(
      ok({ actedAs: "position", topology: "build", topologyVersion: 1, membership: sender, grantKind }),
    );
    const removed = without(source, (grant) => grant.kind === grantKind && grant.holder.role === sender.role);
    expect(removed.grants).toHaveLength(source.grants.length - 1);
    expect(authoriseSend(removed, send({ from: sender, to: recipient, kind }))).toEqual(refused(grantKind));
  });

  it("covers every grant that allows a send, and the lead's read_threads grant allows none", () => {
    const covered = sends.map(([, sender, , kind]) => `${kindOf(kind)} ${sender.role}`);

    expect(
      source.grants
        .filter((grant) => grant.kind !== "read_threads")
        .map((grant) => `${grant.kind} ${grant.holder.role}`),
    ).toEqual(expect.arrayContaining(covered));
    expect(source.grants.filter((grant) => grant.kind !== "read_threads")).toHaveLength(covered.length);
    const onlyReading = without(source, (grant) => grant.holder.role === "lead" && grant.kind !== "read_threads");
    expect(authoriseSend(onlyReading, send({ from: lead, to: worker, kind: "inform" }))).toEqual(refused("message"));
    expect(authoriseSend(onlyReading, send({ from: lead, to: worker, kind: "direct" }))).toEqual(refused("direct"));
  });

  it("lets only the supervisor direct a worker, and the lead direct only the supervisor", () => {
    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "direct" }))).toEqual(refused("direct"));
    expect(authoriseSend(source, send({ from: worker, to: worker, kind: "direct" }))).toEqual(refused("direct"));
    expect(authoriseSend(source, send({ from: worker, to: lead, kind: "inform" }))).toEqual(refused("message"));
    expect(authoriseSend(source, send({ from: supervisor, to: lead, kind: "direct" }))).toEqual(refused("direct"));
  });
});

describe("a send from a person", () => {
  // a holds a lead and two workers, and a/b below it holds a worker.
  const teams = {
    a: { lead: { role: "lead" }, w: { role: "worker", count: 2 }, teams: { b: { w: { role: "worker" } } } },
  };
  const memberships = [member("lead", "a"), member("worker", "a"), member("worker", "a/b")];

  it("an owner who also holds admin acts as owner in either binding order (#555)", () => {
    const source = applied(teams);
    const recipient = party([member("worker", "a")]);
    const from = (roles: readonly PersonRole[]) =>
      authoriseSend(source, { sender: person(roles), recipient, kind: "direct" });
    expect(from(["admin"])).toEqual(asPerson("direct", "admin"));
    expect(from(["owner", "admin"])).toEqual(asOwner("direct"));
    expect(from(["admin", "owner"])).toEqual(asOwner("direct"));
    expect(
      authoriseSend(source, { sender: recipient, recipient: { ...owners(), role: "admin" }, kind: "inform" }),
    ).toEqual(asPosition(member("worker", "a"), "message"));
  });

  it("is allowed from an owner to every position of the topology, of either kind, with a stamp naming the person and the role", () => {
    const source = applied(teams);

    for (const target of memberships) {
      expect(authoriseSend(source, { sender: person(["owner"]), recipient: party([target]), kind: "direct" })).toEqual(
        asOwner("direct"),
      );
      expect(authoriseSend(source, { sender: person(["owner"]), recipient: party([target]), kind: "inform" })).toEqual(
        asOwner("message"),
      );
    }
  });

  it("is allowed from an owner by a grant built in, not recorded: an empty grant set allows it too", () => {
    const source = without(applied(teams), () => true);

    expect(source.grants).toEqual([]);
    expect(
      authoriseSend(source, {
        sender: person(["owner"], { id: "bo" }),
        recipient: party([member("worker", "a/b")]),
        kind: "direct",
      }),
    ).toEqual(asOwner("direct", "bo"));
  });

  it("is refused from a person holding no role, of either kind, to any recipient", () => {
    const source = applied(teams);

    for (const recipient of [...memberships.map((each) => party([each])), owners()]) {
      expect(authoriseSend(source, { sender: person([]), recipient, kind: "direct" })).toEqual(refused("direct"));
      expect(authoriseSend(source, { sender: person([]), recipient, kind: "inform" })).toEqual(refused("message"));
    }
  });

  it("is refused from an owner to a position of another topology", () => {
    const source = applied(teams);

    expect(
      authoriseSend(source, {
        sender: person(["owner"]),
        recipient: party([member("worker", "a")], { topology: "prod" }),
        kind: "direct",
      }),
    ).toEqual(refused("direct"));
  });

  it("is refused to the owners, from an owner too: no grant reaches people from a person", () => {
    const source = applied(teams);

    expect(authoriseSend(source, { sender: person(["owner"]), recipient: owners(), kind: "inform" })).toEqual(
      refused("message"),
    );
    expect(authoriseSend(source, { sender: person(["owner"]), recipient: owners(), kind: "direct" })).toEqual(
      refused("direct"),
    );
  });

  it("throws when the grant set is not of the topology the person's roles were read from", () => {
    const source = applied(teams);

    expect(() =>
      authoriseSend(source, {
        sender: person(["owner"], { topology: "prod" }),
        recipient: party([member("worker", "a")]),
        kind: "direct",
      }),
    ).toThrow("for a sender in prod");
  });
});

describe("whether a party supervises a position", () => {
  // a holds a lead and a worker, and a/b below it holds a lead and a worker; a
  // worker's grants reach its team's leads, to message only.
  const teams = {
    a: {
      lead: { role: "lead" },
      w: { role: "worker" },
      teams: { b: { lead: { role: "lead" }, w: { role: "worker" } } },
    },
  };
  const source = applied(teams);
  const asks = (supervisor: Sender | Recipient, of: RoleInTeam): boolean =>
    supervises(source, { supervisor, position: party([of]) });

  it("is true of a position whose grant to direct reaches the position, in its team or in a team above", () => {
    expect(asks(party([member("lead", "a/b")]), member("worker", "a/b"))).toBe(true);
    expect(asks(party([member("lead", "a")]), member("worker", "a/b"))).toBe(true);
    expect(asks(party([member("lead", "a")]), member("lead", "a/b"))).toBe(true);
  });

  it("is false of a position whose grants reach the position only to message it, or not at all", () => {
    expect(asks(party([member("worker", "a/b")]), member("lead", "a/b"))).toBe(false);
    expect(asks(party([member("lead", "a/b")]), member("lead", "a"))).toBe(false);
    expect(asks(party([member("lead", "a/b")]), member("worker", "a"))).toBe(false);
  });

  it("is true of the owners and of a person holding the owner role, by the grant built in", () => {
    expect(asks(owners(), member("worker", "a/b"))).toBe(true);
    expect(asks(person(["owner"]), member("lead", "a"))).toBe(true);
    expect(
      supervises(
        without(source, () => true),
        { supervisor: owners(), position: party([member("w", "a")]) },
      ),
    ).toBe(true);
  });

  it("is false of a person holding no role", () => {
    expect(asks(person([]), member("worker", "a"))).toBe(false);
  });

  it("is true when one of several memberships reaches, and read through recorded grants: without them no lead supervises", () => {
    expect(asks(party([member("worker", "a"), member("lead", "a/b")]), member("worker", "a/b"))).toBe(true);
    expect(
      supervises(
        without(source, () => true),
        {
          supervisor: party([member("lead", "a")]),
          position: party([member("worker", "a")]),
        },
      ),
    ).toBe(false);
  });

  it("throws when either party is not of the source's topology or a position is not at its version", () => {
    const worker = party([member("worker", "a")]);
    expect(() => supervises(source, { supervisor: owners("prod"), position: worker })).toThrow("for a party in prod");
    expect(() => supervises(source, { supervisor: person(["owner"], { topology: "prod" }), position: worker })).toThrow(
      "for a party in prod",
    );
    expect(() =>
      supervises(source, { supervisor: owners(), position: party([member("worker", "a")], { topology: "prod" }) }),
    ).toThrow("for a party in prod version 1");
    expect(() =>
      supervises(source, { supervisor: owners(), position: party([member("worker", "a")], { version: 2 }) }),
    ).toThrow("for a party in build version 2");
    expect(() =>
      supervises(source, { supervisor: party([member("lead", "a")], { version: 2 }), position: worker }),
    ).toThrow("for a party in build version 2");
  });
});

describe("whether a sender's grants reach a position by its team path and role, read from a document", () => {
  // a holds a lead, and a/b below it held a worker until an apply removed it.
  const document = applied({ a: { lead: { role: "lead" } } }).document;
  const asks = (grantKind: "direct" | "message", sender: Sender, of: RoleInTeam = member("worker", "a/b")): boolean =>
    grantedByPath(document, { grantKind, sender, position: party([of]) });

  it("is true of a position whose role's grant reaches the path, whether or not the document declares a team there", () => {
    expect(asks("direct", party([member("lead", "a")]))).toBe(true);
    expect(asks("message", party([member("lead", "a")]))).toBe(true);
  });

  it("is false of a position whose role's grants do not reach the path, or reach it with another kind", () => {
    expect(asks("direct", party([member("lead", "a")]), member("worker", "c"))).toBe(false);
    expect(asks("direct", party([member("worker", "a")]), member("lead", "a"))).toBe(false);
  });

  it("is true of a person holding the owner role and false of one holding none, by the grants built in", () => {
    expect(asks("message", person(["owner"]))).toBe(true);
    expect(asks("direct", person(["owner"]))).toBe(true);
    expect(asks("direct", person([]))).toBe(false);
  });

  it("throws when either party is not of the document's topology", () => {
    const worker = party([member("worker", "a/b")]);
    expect(() =>
      grantedByPath(document, {
        grantKind: "direct",
        sender: person(["owner"], { topology: "prod" }),
        position: worker,
      }),
    ).toThrow("for a party in prod");
    expect(() =>
      grantedByPath(document, {
        grantKind: "direct",
        sender: party([member("lead", "a")], { topology: "prod" }),
        position: worker,
      }),
    ).toThrow("for a party in prod");
    expect(() =>
      grantedByPath(document, {
        grantKind: "direct",
        sender: person(["owner"]),
        position: party([member("worker", "a/b")], { topology: "prod" }),
      }),
    ).toThrow("for a party in prod");
  });
});

describe("a send to people", () => {
  const teams = {
    a: { lead: { role: "lead" }, w: { role: "worker", count: 2 }, teams: { b: { w: { role: "worker" } } } },
  };
  const memberships = [member("lead", "a"), member("worker", "a"), member("worker", "a/b")];

  it("is allowed from every position to its topology's owners as an inform, with the position's stamp", () => {
    const source = applied(teams);

    for (const sender of memberships) {
      expect(authoriseSend(source, { sender: party([sender]), recipient: owners(), kind: "inform" })).toEqual(
        asPosition(sender, "message"),
      );
    }
  });

  it("is refused from every position to the owners as a directive: no position directs a person", () => {
    const source = applied(teams);

    for (const sender of memberships) {
      expect(authoriseSend(source, { sender: party([sender]), recipient: owners(), kind: "direct" })).toEqual(
        refused("direct"),
      );
    }
  });

  it("is allowed to the owners by a grant built in, not recorded: an empty grant set allows it too", () => {
    const source = without(applied(teams), () => true);

    expect(
      authoriseSend(source, { sender: party([member("worker", "a/b")]), recipient: owners(), kind: "inform" }),
    ).toEqual(asPosition(member("worker", "a/b"), "message"));
  });

  it("is refused to the owners of another topology, and from a position with no membership", () => {
    const source = applied(teams);

    expect(
      authoriseSend(source, { sender: party([member("lead", "a")]), recipient: owners("prod"), kind: "inform" }),
    ).toEqual(refused("message"));
    expect(authoriseSend(source, { sender: party([]), recipient: owners(), kind: "inform" })).toEqual(
      refused("message"),
    );
  });
});

const key = (each: RoleInTeam): string => `${each.role} in ${each.team}`;
const names = (list: readonly RoleInTeam[], each: RoleInTeam): boolean => list.some((one) => key(one) === key(each));

describe("the check and the charter, over any valid topology", () => {
  it("agree: a direct send from A to B is allowed exactly when B's charter names A as directing it and A's names B as directed by it; an inform likewise against the message lists", () => {
    fc.assert(
      fc.property(trees, roles, (teams, declared) => {
        const document = made(normaliseTopology({ topology: "build", teams: asFile(teams), roles: declared }));
        const source = { version: 1, document, grants: grantSet(document) };
        const held = heldRoles(document);
        const charters = new Map<string, Charter>(
          held.map((membership) => [key(membership), buildCharter({ ...source, namesAdmins: true }, membership)]),
        );
        const charterOf = (membership: RoleInTeam): Charter => {
          const charter = charters.get(key(membership));
          if (charter === undefined) throw new Error(`No charter for ${key(membership)}`);
          return charter;
        };
        for (const a of held) {
          for (const b of held) {
            const direct = authoriseSend(source, send({ from: a, to: b, kind: "direct" }));
            const inform = authoriseSend(source, send({ from: a, to: b, kind: "inform" }));

            expect(direct.ok).toBe(names(charterOf(b).directedBy, a));
            expect(direct.ok).toBe(names(charterOf(a).mayDirect, b));
            expect(inform.ok).toBe(names(charterOf(a).mayMessage, b));
            // B's charter names among those who only message it a sender that may inform it and not direct it.
            expect(inform.ok && !direct.ok).toBe(names(charterOf(b).messagedOnlyBy, a));
            if (direct.ok) expect(direct.value).toEqual(asPosition(a, "direct").value);
            if (inform.ok) expect(inform.value).toEqual(asPosition(a, "message").value);
          }
          // Check the grants independently too: the charter and the
          // authority check share the built-in lists.
          const charter = charterOf(a);
          const position = party([a]);
          for (const role of ["owner", "admin"] as const) {
            const sender = person([role]);
            const recipient = { ...owners(), role };
            const direct = authoriseSend(source, { sender, recipient: position, kind: "direct" });
            const inform = authoriseSend(source, { sender, recipient: position, kind: "inform" });
            const directs = authoriseSend(source, { sender: position, recipient, kind: "direct" });
            const informs = authoriseSend(source, { sender: position, recipient, kind: "inform" });

            expect(direct).toEqual(asPerson("direct", role));
            expect(inform).toEqual(asPerson("message", role));
            expect(directs).toEqual(refused("direct"));
            expect(informs).toEqual(asPosition(a, "message"));
            expect(grantedByPath(document, { grantKind: "read_threads", sender, position })).toBe(true);
            expect(supervises(source, { supervisor: sender, position })).toBe(true);
            expect(supervises(source, { supervisor: recipient, position })).toBe(true);
            expect(direct.ok).toBe(charter.directedByPeople.includes(role));
            expect(inform.ok && !direct.ok).toBe(charter.messagedOnlyByPeople.includes(role));
            expect(directs.ok).toBe(charter.mayDirectPeople.includes(role));
            expect(informs.ok).toBe(charter.mayMessagePeople.includes(role));
          }
        }
      }),
    );
  }, 30_000);

  it("allow a send between lists exactly when some pair of them is allowed, and name the first qualifying membership or strongest qualifying person role", () => {
    fc.assert(
      fc.property(
        trees,
        roles,
        fc.oneof(
          fc.record({ kind: fc.constant("position"), picks: fc.array(fc.nat(), { maxLength: 4 }) }),
          fc.record({
            kind: fc.constant("person"),
            roles: fc.array(fc.constantFrom<PersonRole>("admin", "owner"), { maxLength: 4 }),
          }),
        ),
        fc.oneof(
          fc.record({ kind: fc.constant("position"), picks: fc.array(fc.nat(), { maxLength: 4 }) }),
          fc.record({ kind: fc.constant("person_role"), role: fc.constantFrom<PersonRole>("owner", "admin") }),
        ),
        fc.constantFrom<MessageKind>("direct", "inform"),
        (teams, declared, from, to, kind) => {
          const document = made(normaliseTopology({ topology: "build", teams: asFile(teams), roles: declared }));
          const source = { version: 1, document, grants: grantSet(document) };
          const held = heldRoles(document);
          const pick = (picks: readonly number[]): readonly RoleInTeam[] =>
            picks.flatMap((at) => {
              const each = held[at % held.length];
              return each === undefined ? [] : [each];
            });
          const sender: Sender = from.kind === "position" ? party(pick(from.picks)) : person(from.roles);
          const recipients: readonly Recipient[] =
            to.kind === "position" ? pick(to.picks).map((each) => party([each])) : [{ ...owners(), role: to.role }];
          const recipient: Recipient = to.kind === "position" ? party(pick(to.picks)) : { ...owners(), role: to.role };
          const grantKind = kind === "direct" ? "direct" : "message";
          const reachesOne = (one: Sender): boolean =>
            recipients.some((each) => authoriseSend(source, { sender: one, recipient: each, kind }).ok);

          const result = authoriseSend(source, { sender, recipient, kind });

          if (sender.kind === "position") {
            const first = sender.memberships.find((a) => reachesOne(party([a])));
            expect(result).toEqual(first === undefined ? refused(grantKind) : asPosition(first, grantKind));
          } else {
            const allowed = sender.roles.filter((role) => reachesOne(person([role])));
            const first = allowed.includes("owner") ? "owner" : allowed[0];
            expect(result).toEqual(first === undefined ? refused(grantKind) : asPerson(grantKind, first));
          }
        },
      ),
    );
  }, 30_000);
});

// Given a stamp a send was allowed under and the grant set of a later version,
// when the stamp is judged against it, then whether a grant of the stamp's
// kind still reaches the recipient from the membership or role it names.
describe("a stamp", () => {
  const teams = {
    a: { lead: { role: "lead" }, w: { role: "worker", count: 2 }, teams: { b: { w: { role: "worker" } } } },
  };
  const lead = member("lead", "a");
  const worker = member("worker", "a/b");

  function stampOf(source: Source, checked: Send): AuthorityStamp {
    const result = authoriseSend(source, checked);
    if (!result.ok) throw new Error("The send was refused");
    return result.value;
  }

  it("names the membership or the person role it was held by, and its kind", () => {
    const source = applied(teams);
    const inform = stampOf(source, send({ from: lead, to: worker, kind: "inform" }));
    const owner = stampOf(source, { sender: person(["owner"]), recipient: party([worker]), kind: "inform" });

    expect(reliedGrant(inform)).toEqual({
      holder: { kind: "membership", membership: { role: "lead", team: "a" } },
      grantKind: "message",
    });
    expect(reliedGrant(owner)).toEqual({ holder: { kind: "person_role", role: "owner" }, grantKind: "message" });
  });

  it("stands under the grant set it was given under", () => {
    const source = applied(teams);
    const stamp = stampOf(source, send({ from: lead, to: worker, kind: "direct" }));

    expect(grantStands(source.grants, { relied: reliedGrant(stamp), recipient: [worker] })).toBe(true);
  });

  it("does not stand once the grant it rested on is gone, though another kind still reaches", () => {
    const source = applied(teams);
    const stamp = stampOf(source, send({ from: lead, to: worker, kind: "direct" }));
    const later = without(source, (grant) => grant.kind === "direct" && key(grant.holder) === key(lead));

    expect(authoriseSend(later, send({ from: lead, to: worker, kind: "inform" })).ok).toBe(true);
    expect(grantStands(later.grants, { relied: reliedGrant(stamp), recipient: [worker] })).toBe(false);
  });

  it("does not stand on a grant another membership holds", () => {
    const source = applied(teams);
    const stamp = stampOf(source, send({ from: lead, to: worker, kind: "direct" }));
    const moved = source.grants.map((grant) =>
      grant.kind === "direct" && key(grant.holder) === key(lead) ? { ...grant, holder: member("worker", "a") } : grant,
    );

    expect(grantStands(moved, { relied: reliedGrant(stamp), recipient: [worker] })).toBe(false);
  });

  it("stands when the grant reaches any one of the recipient's memberships, and not when it reaches none", () => {
    const source = applied(teams);
    const stamp = stampOf(source, send({ from: lead, to: worker, kind: "direct" }));

    expect(grantStands(source.grants, { relied: reliedGrant(stamp), recipient: [member("worker", "z"), worker] })).toBe(
      true,
    );
    expect(grantStands(source.grants, { relied: reliedGrant(stamp), recipient: [] })).toBe(false);
  });

  it("from a person stands under any grant set, since it rests on a built-in grant", () => {
    const source = applied(teams);
    const stamp = stampOf(source, { sender: person(["owner"]), recipient: party([worker]), kind: "direct" });

    expect(grantStands([], { relied: reliedGrant(stamp), recipient: [worker] })).toBe(true);
  });

  it("stands under a later version exactly when that version's charters let its membership direct the recipient, over any two valid topologies", () => {
    fc.assert(
      fc.property(trees, roles, roles, (teams, before, after) => {
        const sentUnder = made(normaliseTopology({ topology: "build", teams: asFile(teams), roles: before }));
        const source = { version: 1, document: sentUnder, grants: grantSet(sentUnder) };
        const later = made(normaliseTopology({ topology: "build", teams: asFile(teams), roles: after }));
        const laterSource = { version: 2, document: later, grants: grantSet(later) };
        const held = heldRoles(sentUnder);
        for (const a of held) {
          for (const b of held) {
            const sent = authoriseSend(source, send({ from: a, to: b, kind: "direct" }));
            if (!sent.ok) continue;
            // An independent reading: the later version's charter of b, not the check.
            const directedBy = buildCharter(laterSource, b).directedBy;

            expect(grantStands(laterSource.grants, { relied: reliedGrant(sent.value), recipient: [b] })).toBe(
              names(directedBy, a),
            );
          }
        }
      }),
    );
  }, 30_000);
});
