import { inboxProjector } from "../inbox/inbox.ts";
import { messageOthersProjector } from "../message-others/message-others.ts";
import { positionListProjector } from "../position-list/position-list.ts";
import type { Projector } from "../projection/projection.ts";
import { standingInviteListProjector } from "../standing-invite-list/standing-invite-list.ts";

// Every query model's projector. `handle` projects each command's events
// through all of them, and opening a workspace rebuilds any whose version has
// changed, so a projector left out of this list is never kept up to date.

/** The projectors of the core's query models. */
export const PROJECTORS: readonly Projector[] = [
  inboxProjector,
  messageOthersProjector,
  positionListProjector,
  standingInviteListProjector,
];
