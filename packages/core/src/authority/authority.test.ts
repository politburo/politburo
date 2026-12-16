import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { asFile, heldRoles, roles, trees } from "../../test-support/topology/arbitrary-topology.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { buildCharter, type Charter } from "../charter/charter.ts";
import { type Grant, grantSet, type RoleInTeam } from "../grant-set/grant-set.ts";
import type { JsonObject } from "../json/json.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { err, ok } from "../result/result.ts";
import { type NormalisedTopology, normaliseTopology } from "../topology-document/topology-document.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { type AuthoritySource, type AuthorityStamp, authoriseSend, type Send, type SendParty } from "./authority.ts";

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
): SendParty {
  return { topology: made(topologyName(topology)), topologyVersion: version, memberships };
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
      ok({ topology: "build", topologyVersion: 3, membership: { role: "lead", team: "a" }, grantKind: "direct" }),
    );
  });

  it("needs a direct grant for a direct message, and a message grant does not do", () => {
    const declared = { lead: { grants: [{ may: "message", over: "team" }] } };
    const source = applied(teams, { roles: declared });
    const lead = member("lead", "a");
    const worker = member("worker", "a");

    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "direct" }))).toEqual(refused("direct"));
    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "inform" }))).toEqual(
      ok({ topology: "build", topologyVersion: 1, membership: lead, grantKind: "message" }),
    );
  });

  it("needs a message grant for an inform, and a direct grant does not do", () => {
    const declared = { lead: { grants: [{ may: "direct", over: "team" }] } };
    const source = applied(teams, { roles: declared });
    const lead = member("lead", "a");
    const worker = member("worker", "a");

    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "inform" }))).toEqual(refused("message"));
    expect(authoriseSend(source, send({ from: lead, to: worker, kind: "direct" }))).toEqual(
      ok({ topology: "build", topologyVersion: 1, membership: lead, grantKind: "direct" }),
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
      ok({ topology: "build", topologyVersion: 1, membership: lead, grantKind: "direct" }),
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
      ok({ topology: "build", topologyVersion: 1, membership: worker, grantKind: "message" }),
    );
    expect(authoriseSend(source, unreached)).toEqual(refused("message"));
  });

  it("is allowed when any one of the sender's memberships holds the grant, and names the first that does", () => {
    const source = applied(teams);
    const worker = member("worker", "a");
    const lead = member("lead", "a");
    const recipient = party([member("worker", "a/b")]);

    expect(authoriseSend(source, { sender: party([worker, lead]), recipient, kind: "direct" })).toEqual(
      ok({ topology: "build", topologyVersion: 1, membership: lead, grantKind: "direct" }),
    );
    // a's worker and lead both message a's lead: the first in the list is named.
    const both = party([member("lead", "a")]);
    expect(authoriseSend(source, { sender: party([worker, lead]), recipient: both, kind: "inform" })).toEqual(
      ok({ topology: "build", topologyVersion: 1, membership: worker, grantKind: "message" }),
    );
    expect(authoriseSend(source, { sender: party([lead, worker]), recipient: both, kind: "inform" })).toEqual(
      ok({ topology: "build", topologyVersion: 1, membership: lead, grantKind: "message" }),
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
      ok({ topology: "build", topologyVersion: 1, membership: sender, grantKind }),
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
          held.map((membership) => [key(membership), buildCharter(source, membership)]),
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
            if (direct.ok) expect(direct.value.membership).toEqual(a);
            if (inform.ok) expect(inform.value.membership).toEqual(a);
          }
        }
      }),
    );
  }, 30_000);

  it("allow a send between lists of memberships exactly when some pair of them is allowed, and name the first sender membership that is", () => {
    fc.assert(
      fc.property(
        trees,
        roles,
        fc.array(fc.nat(), { maxLength: 4 }),
        fc.array(fc.nat(), { maxLength: 4 }),
        fc.constantFrom<MessageKind>("direct", "inform"),
        (teams, declared, senderPicks, recipientPicks, kind) => {
          const document = made(normaliseTopology({ topology: "build", teams: asFile(teams), roles: declared }));
          const source = { version: 1, document, grants: grantSet(document) };
          const held = heldRoles(document);
          const pick = (picks: readonly number[]): readonly RoleInTeam[] =>
            picks.flatMap((at) => {
              const each = held[at % held.length];
              return each === undefined ? [] : [each];
            });
          const senders = pick(senderPicks);
          const recipients = pick(recipientPicks);

          const result = authoriseSend(source, { sender: party(senders), recipient: party(recipients), kind });

          const first = senders.find((a) =>
            recipients.some((b) => authoriseSend(source, send({ from: a, to: b, kind })).ok),
          );
          expect(result).toEqual(
            first === undefined
              ? refused(kind === "direct" ? "direct" : "message")
              : ok({
                  topology: "build",
                  topologyVersion: 1,
                  membership: first,
                  grantKind: kind === "direct" ? "direct" : "message",
                }),
          );
        },
      ),
    );
  }, 30_000);
});
