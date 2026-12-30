import type { DeclaredStreams, Policy } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import { type CreatePosition, Position } from "../position/position.ts";
import { ok } from "../result/result.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { RoleInvite, type RoleInviteEvent } from "./role-invite.ts";

// What a role invite's events lead to on other streams. The invite decides
// which position a redemption takes; the position decides the binding. The
// policy sits here, beside the event it reads, so the position never depends
// on the invite.

/** Only a group redemption opens a position. Its binding policy loads it next. */
export function createInvitedPosition(creation: () => CreatePosition | undefined): Policy<EventBody<RoleInviteEvent>> {
  return {
    name: "CreateInvitedPosition",
    source: RoleInvite,
    streams(event) {
      const streams =
        event.type === "RoleInviteRedeemed" && creation() ? [Position.stream(event.payload.position)] : [];
      return { reads: streams, writes: streams };
    },
    async decide(models, event, context) {
      if (event.type !== "RoleInviteRedeemed") return ok([]);
      const command = creation();
      if (!command) return ok([]);
      const { model } = await models.load(Position, event.payload.position);
      return model.create(command, context);
    },
  };
}

/** Binds a session to the position a redemption took, with one SessionBound. */
export const bindInvitedSession: Policy<EventBody<RoleInviteEvent>> = {
  name: "BindInvitedSession",
  source: RoleInvite,
  streams(event) {
    switch (event.type) {
      case "RoleInviteRedeemed": {
        const streams = [Position.stream(event.payload.position)];
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      case "RoleInviteIssued":
        // Issuing leads to nothing; only the handler that redeems names this policy.
        return { reads: [], writes: [] } satisfies DeclaredStreams;
      default:
        return unreachable(event);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "RoleInviteRedeemed": {
        const invite = roleInviteId(event.stream.id);
        if (!invite.ok) {
          throw new Error(`RoleInviteRedeemed is in a stream whose id does not parse: ${invite.error.code}`);
        }
        const { position } = event.payload;
        const { model } = await models.load(Position, position);
        return model.bind(
          { commandId: event.commandId, position, boundBy: { kind: "role_invite", id: invite.value } },
          context,
        );
      }
      case "RoleInviteIssued":
        return ok([]);
      default:
        return unreachable(event);
    }
  },
};
