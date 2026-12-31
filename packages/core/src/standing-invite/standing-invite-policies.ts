import type { DeclaredStreams, Policy } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import { type CreatePosition, Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { ok } from "../result/result.ts";
import { standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { StandingInvite } from "./standing-invite.ts";
import type { StandingInviteEvent } from "./standing-invite-events.ts";

// What a standing invite's events lead to on other streams. The invite
// decides which position a join takes and the generation it binds; the
// position decides the binding. The policy sits here, beside the event it
// reads, so the position never depends on the invite.

/**
 * Binds a session to the position a join took, with one SessionBound. The
 * join recorded the generation it bound, which the position computes for
 * itself: the two disagreeing is a bug, since the join read the position in
 * the same transaction, so it throws rather than bind another generation
 * than the invite's stream says.
 */
export const bindStandingSession: Policy<EventBody<StandingInviteEvent>> = {
  name: "BindStandingSession",
  source: StandingInvite,
  streams(event) {
    switch (event.type) {
      case "StandingInviteRedeemed": {
        const streams = [Position.stream(event.payload.position)];
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      case "StandingInviteIssued":
      case "StandingInviteRevoked":
        // Neither leads to anything here; only the handler that joins names this policy.
        return { reads: [], writes: [] } satisfies DeclaredStreams;
      default:
        return unreachable(event);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "StandingInviteRedeemed": {
        const invite = standingInviteId(event.stream.id);
        if (!invite.ok) {
          throw new Error(`StandingInviteRedeemed is in a stream whose id does not parse: ${invite.error.code}`);
        }
        const { position, generation } = event.payload;
        const { model } = await models.load(Position, position);
        const bound = model.bind(
          { commandId: event.commandId, position, boundBy: { kind: "standing_invite", id: invite.value } },
          context,
        );
        if (bound.ok) {
          for (const each of bound.value) {
            if (each.type === "SessionBound" && each.payload.generation !== generation) {
              throw new Error(
                `Invite ${invite.value} joined generation ${generation} of ${position}, and the position would bind ${each.payload.generation}`,
              );
            }
          }
        }
        return bound;
      }
      case "StandingInviteIssued":
      case "StandingInviteRevoked":
        return ok([]);
      default:
        return unreachable(event);
    }
  },
};

/**
 * Revokes the invite a replacement replaces, recording the replacement, with
 * the StandingInviteRevoked that invite decides for itself (#493). It runs in
 * the issue's own transaction, so a second replacement of one invite meets it
 * replaced already and is refused, and no join finds the old invite and the new both
 * open. The issue judged the invite it replaces in that transaction, so a
 * refusal here is a bug, which `handle` throws for rather than store.
 */
export const revokeReplacedInvite: Policy<EventBody<StandingInviteEvent>> = {
  name: "RevokeReplacedInvite",
  source: StandingInvite,
  streams(event) {
    switch (event.type) {
      case "StandingInviteIssued": {
        const [replaced] = event.payload.replaces;
        const streams = replaced === undefined ? [] : [StandingInvite.stream(replaced)];
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      case "StandingInviteRedeemed":
      case "StandingInviteRevoked":
        // Neither leads to anything here; only the handler that issues names this policy.
        return { reads: [], writes: [] } satisfies DeclaredStreams;
      default:
        return unreachable(event);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "StandingInviteIssued": {
        const [replaced] = event.payload.replaces;
        if (replaced === undefined) return ok([]);
        const invite = standingInviteId(event.stream.id);
        if (!invite.ok) {
          throw new Error(`StandingInviteIssued is in a stream whose id does not parse: ${invite.error.code}`);
        }
        const { model } = await models.load(StandingInvite, replaced);
        return model.replace(
          {
            commandId: event.commandId,
            topology: event.payload.topology,
            replacedBy: invite.value,
            revokedBy: event.payload.issuedBy,
          },
          context,
        );
      }
      case "StandingInviteRedeemed":
      case "StandingInviteRevoked":
        return ok([]);
      default:
        return unreachable(event);
    }
  },
};

/** Retire the old seat before creating its successor. Binding follows this policy. */
export function openStandingSeat(
  read: () => { readonly creation: CreatePosition; readonly retire?: PositionId } | undefined,
): Policy<EventBody<StandingInviteEvent>> {
  return {
    name: "OpenStandingSeat",
    source: StandingInvite,
    streams() {
      const opening = read();
      const streams = opening
        ? [Position.stream(opening.creation.position), ...(opening.retire ? [Position.stream(opening.retire)] : [])]
        : [];
      return { reads: streams, writes: streams };
    },
    async decide(models, event, context) {
      const opening = read();
      if (!opening || event.type !== "StandingInviteRedeemed") return ok([]);
      const { creation, retire } = opening;
      const { model } = await models.load(Position, creation.position);
      const created = model.create(creation, context);
      if (!created.ok || !retire) return created;
      const { model: old } = await models.load(Position, retire);
      return ok([old.replaceSession({ commandId: event.commandId, position: retire }, context), ...created.value]);
    },
  };
}
