import { type GrantSet, type RoleInTeam, reaches, sameRoleInTeam } from "../grant-set/grant-set.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { NormalisedTopology } from "../topology-document/topology-document.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import type { GrantKind } from "../topology-document/topology-roles.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Whether one position may send a message of a kind to another, decided from
// the recorded grant set of their topology alone, the set the charter is
// generated from. A pure function, not a model: it reads no stream and
// records nothing. The send command, which Delivery (package 5) adds, is to
// call it, record the stamp it gives on the message, and store nothing for a
// refused send.

/** What the check reads: an applied version of a topology and the grant set it recorded. An applied topology's state is one. */
export type AuthoritySource = {
  readonly version: number;
  readonly document: Pick<NormalisedTopology, "topology">;
  readonly grants: GrantSet;
};

/**
 * A sender or a recipient as the check sees it: the topology and version its
 * position belongs to, and the roles it holds in teams there. One membership
 * today, as a position's state records it; a list, so several need no change.
 * The check trusts what it is given: a caller takes all three from the
 * position's loaded state, never from what a request says of itself.
 */
export type SendParty = {
  readonly topology: TopologyName;
  readonly topologyVersion: number;
  readonly memberships: readonly RoleInTeam[];
};

/** One send to be checked: who sends, to whom, and the kind of message. */
export type Send = { readonly sender: SendParty; readonly recipient: SendParty; readonly kind: MessageKind };

/**
 * What an allowed send relied on, for Delivery to record on the message: the
 * topology and its version, the membership the sender acted under and the
 * kind of grant used. Plain JSON. A reference to the membership's own event
 * joins it when memberships have events (package 13).
 */
export type AuthorityStamp = {
  readonly topology: TopologyName;
  readonly topologyVersion: number;
  readonly membership: RoleInTeam;
  readonly grantKind: GrantKind;
};

/** Every refused send, whatever the reason: no grant of the kind needed reaches the recipient. */
export type SendNotAuthorised = { readonly code: "send_not_authorised"; readonly grantKind: GrantKind };

/**
 * Decide a send. It is allowed when any one of the sender's memberships holds
 * a grant of the kind the message needs whose scope reaches any one of the
 * recipient's memberships: a union, with no deny rules. When several of the
 * sender's memberships would do, the stamp names the first in its list. A
 * recipient in another topology is refused, since bridges do not exist yet.
 *
 * Throws when the source is not the sender's topology at the version both
 * parties belong to: that is a caller passing the wrong grant set, or a
 * position left at an earlier version, which re-apply must never leave.
 */
export function authoriseSend(source: AuthoritySource, send: Send): Result<AuthorityStamp, SendNotAuthorised> {
  const topology = source.document.topology;
  const { sender, recipient } = send;
  if (sender.topology !== topology || sender.topologyVersion !== source.version) {
    throw new Error(
      `The authority check was given topology ${topology} version ${source.version} for a sender in ${sender.topology} version ${sender.topologyVersion}`,
    );
  }
  const grantKind = grantKindFor(send.kind);
  const refused = err({ code: "send_not_authorised", grantKind });
  if (recipient.topology !== topology) return refused;
  if (recipient.topologyVersion !== source.version) {
    throw new Error(
      `The authority check was given topology ${topology} version ${source.version} for a recipient at version ${recipient.topologyVersion}`,
    );
  }
  const membership = sender.memberships.find((held) =>
    source.grants.some(
      (grant) =>
        grant.kind === grantKind &&
        sameRoleInTeam(grant.holder, held) &&
        recipient.memberships.some((target) => reaches(grant, target)),
    ),
  );
  if (membership === undefined) return refused;
  return ok({
    topology,
    topologyVersion: source.version,
    membership: { role: membership.role, team: membership.team },
    grantKind,
  });
}

/** The grant a message of each kind needs. Neither implies the other, as in the grant set. */
function grantKindFor(kind: MessageKind): GrantKind {
  switch (kind) {
    case "direct":
      return "direct";
    case "inform":
      return "message";
    default:
      return unreachable(kind);
  }
}
