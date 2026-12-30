import { z } from "zod";
import { type GrantSet, type RoleInTeam, reaches, reachesByPath, sameRoleInTeam } from "../grant-set/grant-set.ts";
import { isPersonId } from "../identity/identity.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { PEOPLE_OVER_POSITIONS, POSITIONS_OVER_PEOPLE } from "../person-grants/person-grants.ts";
import { err, ok, type Result } from "../result/result.ts";
import { type PersonRole, storedPersonRole, storedPersonRoleWithAdmin } from "../role-bindings/role-bindings.ts";
import {
  type NormalisedTopology,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { GRANT_KINDS, type GrantKind } from "../topology-document/topology-roles.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Whether a sender may send a message of a kind to a recipient, decided from
// the recorded grant set of their topology and the grants between people's
// roles and positions that every topology has built in: the grants the
// charter is generated from. A pure function, not a model: it reads no stream
// and records nothing. The send command, which Delivery (package 5) adds, is
// to call it, record the stamp it gives on the message, and store nothing for
// a refused send.

/** What the check reads: an applied version of a topology and the grant set it recorded. An applied topology's state is one. */
export type AuthoritySource = {
  readonly version: number;
  readonly document: Pick<NormalisedTopology, "topology">;
  readonly grants: GrantSet;
};

/**
 * A position as the check sees it: the topology and version it belongs to,
 * and the roles it holds in teams there. One membership today, as a
 * position's state records it; a list, so several need no change. The check
 * trusts what it is given: a caller takes all three from the position's
 * loaded state, never from what a request says of itself.
 */
export type PositionParty = {
  readonly kind: "position";
  readonly topology: TopologyName;
  readonly topologyVersion: number;
  readonly memberships: readonly RoleInTeam[];
};

/**
 * A person sending: the person's id, and the roles they hold in the topology.
 * A caller reads the roles from the topology's loaded role bindings, never
 * from a request, as it reads a position's memberships from its state.
 */
export type PersonParty = {
  readonly kind: "person";
  readonly topology: TopologyName;
  readonly person: string;
  readonly roles: readonly PersonRole[];
};

/** The holders of one person role in a topology, as a recipient: a person is addressed by role, never by name. */
export type PersonRoleParty = {
  readonly kind: "person_role";
  readonly topology: TopologyName;
  readonly role: PersonRole;
};

/** Who may send: a position or a person. */
export type Sender = PositionParty | PersonParty;

/** Who may be sent to: a position or the holders of a person role. */
export type Recipient = PositionParty | PersonRoleParty;

/** Any party to a send. */
export type SendParty = Sender | Recipient;

/** One send to be checked: who sends, to whom, and the kind of message. */
export type Send = { readonly sender: Sender; readonly recipient: Recipient; readonly kind: MessageKind };

/**
 * What an allowed send relied on, for Delivery to record on the message: the
 * topology and its version, who the sender acted as and the kind of grant
 * used. A position acted under a membership, its team and role; a person
 * acted under a person role, and is named by id. Plain JSON. A reference to
 * the membership's own event joins it when memberships have events (package
 * 13).
 */
export type AuthorityStamp<R extends PersonRole = PersonRole> =
  | {
      readonly actedAs: "position";
      readonly topology: TopologyName;
      readonly topologyVersion: number;
      readonly membership: RoleInTeam;
      readonly grantKind: GrantKind;
    }
  | {
      readonly actedAs: "person";
      readonly topology: TopologyName;
      readonly topologyVersion: number;
      readonly person: string;
      readonly role: R;
      readonly grantKind: GrantKind;
    };

/** A membership as stamps and relied grants store it, one schema so the two cannot drift apart. */
const storedMembership = z.strictObject({ role: storedRoleName, team: storedTeamPath });

/** A stamp as the message's and the delivery's events record it, strict all the way down. */
function stampWith<R extends PersonRole>(role: z.ZodType<R>): z.ZodType<AuthorityStamp<R>> {
  return z.discriminatedUnion("actedAs", [
    z.strictObject({
      actedAs: z.literal("position"),
      topology: storedTopologyName,
      topologyVersion: z.int().min(1),
      membership: storedMembership,
      grantKind: z.enum(GRANT_KINDS),
    }),
    z.strictObject({
      actedAs: z.literal("person"),
      topology: storedTopologyName,
      topologyVersion: z.int().min(1),
      person: z.string().refine(isPersonId, "not a person's id"),
      role,
      grantKind: z.enum(GRANT_KINDS),
    }),
  ]);
}
export const storedOwnerStamp: z.ZodType<AuthorityStamp<"owner">> = stampWith(storedPersonRole);
export const storedAuthorityStamp: z.ZodType<AuthorityStamp> = stampWith(storedPersonRoleWithAdmin);

/** Every refused send, whatever the reason: no grant of the kind needed reaches the recipient. */
export type SendNotAuthorised = { readonly code: "send_not_authorised"; readonly grantKind: GrantKind };

/**
 * Decide a send. It is allowed when any one of the sender's holdings (a
 * position's memberships, a person's roles) holds a grant of the kind the
 * message needs that reaches any one of the recipient's holdings: a union,
 * with no deny rules. The grants are the recorded set and the built-in grants
 * between people's roles and positions, read through one rule. When several
 * holdings would do, the stamp names the first membership or the stronger person role, owner before admin. A
 * recipient in another topology is refused, since bridges do not exist yet.
 *
 * Throws when the source is not the sender's topology, or a position party
 * is not at the source's version: that is a caller passing the wrong grant
 * set, or a position left at an earlier version, which re-apply must never
 * leave. A person's roles are not versioned with the topology.
 */
export function authoriseSend(source: AuthoritySource, send: Send): Result<AuthorityStamp, SendNotAuthorised> {
  const topology = source.document.topology;
  const { sender, recipient } = send;
  if (sender.topology !== topology || (sender.kind === "position" && sender.topologyVersion !== source.version)) {
    const at = sender.kind === "position" ? `${sender.topology} version ${sender.topologyVersion}` : sender.topology;
    throw new Error(
      `The authority check was given topology ${topology} version ${source.version} for a sender in ${at}`,
    );
  }
  const grantKind = grantKindFor(send.kind);
  const refused = err({ code: "send_not_authorised", grantKind });
  if (recipient.topology !== topology) return refused;
  if (recipient.kind === "position" && recipient.topologyVersion !== source.version) {
    throw new Error(
      `The authority check was given topology ${topology} version ${source.version} for a recipient at version ${recipient.topologyVersion}`,
    );
  }
  const targets = holdings(recipient);
  const allowed = (holding: Holding): boolean => granted(source.grants, { grantKind, holding, targets });
  const topologyVersion = source.version;
  switch (sender.kind) {
    case "position": {
      const membership = sender.memberships.find((each) => allowed({ kind: "membership", membership: each }));
      if (membership === undefined) return refused;
      const { role, team } = membership;
      return ok({ actedAs: "position", topology, topologyVersion, membership: { role, team }, grantKind });
    }
    case "person": {
      const role = (["owner", "admin"] as const).find(
        (each) => sender.roles.includes(each) && allowed({ kind: "person_role", role: each }),
      );
      if (role === undefined) return refused;
      return ok({ actedAs: "person", topology, topologyVersion, person: sender.person, role, grantKind });
    }
    default:
      return unreachable(sender);
  }
}

/**
 * Whether `supervisor` is a supervisor of `position` under `source`: whether
 * one of its holdings (a position's memberships, a person's roles, or the
 * person role addressed) holds a `direct` grant, recorded or built in, that
 * reaches one of the position's. So owners and admins supervise every position, as
 * their built-in grant to direct reaches each. Read through the one rule
 * {@link authoriseSend} reads grants by.
 *
 * Throws when either party is not of the source's topology, or a position
 * party is not at the source's version: a caller passing the wrong grant set,
 * as {@link authoriseSend} throws for one.
 */
export function supervises(
  source: AuthoritySource,
  asked: { readonly supervisor: SendParty; readonly position: PositionParty },
): boolean {
  const topology = source.document.topology;
  const { supervisor, position } = asked;
  const offSource = [position, supervisor].find(
    (party) => party.topology !== topology || (party.kind === "position" && party.topologyVersion !== source.version),
  );
  if (offSource !== undefined) {
    throw new Error(
      `The supervision check was given topology ${topology} version ${source.version} for a party in ${offSource.topology}${offSource.kind === "position" ? ` version ${offSource.topologyVersion}` : ""}`,
    );
  }
  const targets = holdings(position);
  return holdingsOf(supervisor).some((holding) => granted(source.grants, { grantKind: "direct", holding, targets }));
}

/**
 * Whether `sender` holds a grant of `grantKind` reaching `position` by the
 * grants `document` gives, each of the position's memberships read as a team
 * path and a role whether or not `document` declares them: what the check
 * asks of a declared position, for one an apply took out of the document. A
 * position is given grants by its own roles there, read through
 * `reachesByPath`, and a person by the built-in grants of their roles, which
 * reach every position. A grant the document no longer gives reaches
 * nothing, so a grant taken away is gone; one kept still reaches a team the
 * document removed.
 */
export function grantedByPath(
  document: Pick<NormalisedTopology, "topology" | "roles">,
  asked: { readonly grantKind: GrantKind; readonly sender: Sender; readonly position: PositionParty },
): boolean {
  const { grantKind, sender, position } = asked;
  const offDocument = [position, sender].find((party) => party.topology !== document.topology);
  if (offDocument !== undefined) {
    throw new Error(`The check by path was given topology ${document.topology} for a party in ${offDocument.topology}`);
  }
  switch (sender.kind) {
    case "position":
      return sender.memberships.some((holder) =>
        position.memberships.some((target) => reachesByPath(document, { kind: grantKind, holder, target })),
      );
    case "person":
      // No recorded grant is held by a person, so the built-in grants alone, read by the one rule, decide.
      return holdingsOf(sender).some((holding) => granted([], { grantKind, holding, targets: holdings(position) }));
    default:
      return unreachable(sender);
  }
}

/** What any party holds, as grants see it: a position's memberships, a person's roles or the person role addressed. */
function holdingsOf(party: SendParty): readonly Holding[] {
  switch (party.kind) {
    case "position":
    case "person_role":
      return holdings(party);
    case "person":
      return party.roles.map((role) => ({ kind: "person_role", role }));
    default:
      return unreachable(party);
  }
}

/**
 * The grant a stamp says a send relied on: the membership or person role
 * that held it, and its kind. The inbox keeps it beside each delivery, so a
 * plan can judge a directive against a later version's grants.
 */
export type ReliedGrant = { readonly holder: Holding; readonly grantKind: GrantKind };

/** A relied grant as the inbox stores it, strict all the way down. */
export const storedReliedGrant: z.ZodType<ReliedGrant> = z.strictObject({
  holder: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("membership"),
      membership: storedMembership,
    }),
    z.strictObject({ kind: z.literal("person_role"), role: storedPersonRoleWithAdmin }),
  ]),
  grantKind: z.enum(GRANT_KINDS),
});

/** The grant `stamp` names. */
export function reliedGrant(stamp: AuthorityStamp): ReliedGrant {
  switch (stamp.actedAs) {
    case "position":
      return { holder: { kind: "membership", membership: stamp.membership }, grantKind: stamp.grantKind };
    case "person":
      return { holder: { kind: "person_role", role: stamp.role }, grantKind: stamp.grantKind };
    default:
      return unreachable(stamp);
  }
}

/**
 * Whether the grant a send relied on is still in `grants`, for a position
 * holding `recipient`'s memberships: some grant of its kind, recorded or
 * built in, held by the membership or person role it names, reaches one of
 * them. It reads the grants by the one rule the send was decided by, so a
 * stamp stands under the grant set it was given under. It judges the
 * membership the stamp names, not the one its sender holds in `grants`' own
 * version: a sender moved to another role while the grant it relied on stays
 * is not listed, though a later send of its own would be judged by its new
 * role. A person role's grants are built in, and no version removes them.
 */
export function grantStands(
  grants: GrantSet,
  standing: { readonly relied: ReliedGrant; readonly recipient: readonly RoleInTeam[] },
): boolean {
  const { relied, recipient } = standing;
  const targets = recipient.map((membership): Holding => ({ kind: "membership", membership }));
  return granted(grants, { grantKind: relied.grantKind, holding: relied.holder, targets });
}

/** Whether a grant of `grantKind` in `grants`, recorded or built in, is held by `holding` and reaches one of `targets`. */
function granted(
  grants: GrantSet,
  asked: { readonly grantKind: GrantKind; readonly holding: Holding; readonly targets: readonly Holding[] },
): boolean {
  const { grantKind, holding, targets } = asked;
  return entitlements(grants).some(
    (grant) => grant.kind === grantKind && grant.heldBy(holding) && targets.some((target) => grant.reaches(target)),
  );
}

/** What holds a grant and what a grant reaches: a role held in a team, or a role held by people. */
export type Holding =
  | { readonly kind: "membership"; readonly membership: RoleInTeam }
  | { readonly kind: "person_role"; readonly role: PersonRole };

/** One grant, recorded or built in, as the check reads it: its kind, whom it is held by and whom it reaches. */
interface Entitlement {
  readonly kind: GrantKind;
  readonly heldBy: (holding: Holding) => boolean;
  readonly reaches: (target: Holding) => boolean;
}

/**
 * Every grant of the topology: the recorded set, whose scopes the one reach
 * rule reads, then the built-in grants of people's roles over every position
 * and of every position over people's roles.
 */
function entitlements(grants: GrantSet): readonly Entitlement[] {
  return [
    ...grants.map(
      (grant): Entitlement => ({
        kind: grant.kind,
        heldBy: (holding) => holding.kind === "membership" && sameRoleInTeam(grant.holder, holding.membership),
        reaches: (target) => target.kind === "membership" && reaches(grant, target.membership),
      }),
    ),
    ...PEOPLE_OVER_POSITIONS.map(
      ({ role, kind }): Entitlement => ({
        kind,
        heldBy: (holding) => holding.kind === "person_role" && holding.role === role,
        reaches: (target) => target.kind === "membership",
      }),
    ),
    ...POSITIONS_OVER_PEOPLE.map(
      ({ role, kind }): Entitlement => ({
        kind,
        heldBy: (holding) => holding.kind === "membership",
        reaches: (target) => target.kind === "person_role" && target.role === role,
      }),
    ),
  ];
}

/** What a recipient holds, as grants see it. */
function holdings(party: Recipient): readonly Holding[] {
  switch (party.kind) {
    case "position":
      return party.memberships.map((membership) => ({ kind: "membership", membership }));
    case "person_role":
      return [{ kind: "person_role", role: party.role }];
    default:
      return unreachable(party);
  }
}

/** The grant a message of each kind needs. Neither implies the other, as in the grant set. */
export function grantKindFor(kind: MessageKind): GrantKind {
  switch (kind) {
    case "direct":
      return "direct";
    case "inform":
      return "message";
    default:
      return unreachable(kind);
  }
}
