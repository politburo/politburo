import { clearDue, dueAt } from "../due/due.ts";
import { readLog } from "../event-store/event-store.ts";
import type { Host } from "../host/host.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { StandingInvite } from "./standing-invite.ts";

/** A sequence, not the position alone, distinguishes consecutive joins to the same seat.
 * Reconstruct the notice from the redemption and immutable origin, even after retirement.
 * A failed tell leaves its mark for the runner's retry. */
export async function tellStandingJoin(host: Pick<Host, "storage" | "tellPeople">, key: PositionId): Promise<void> {
  const notice = await host.storage.transaction(async (tx) => {
    if ((await dueAt(tx, { kind: "standing_join", stream: key })) === undefined) return undefined;
    const sequence = Number(key);
    const [event] = await readLog(tx, { after: sequence - 1, limit: 1 });
    if (!event || event.sequence !== sequence || event.stream.kind !== StandingInvite.streamKind)
      throw new Error("Missing standing join");
    const joined = parseEvent(StandingInvite, event);
    if (joined.type !== "StandingInviteRedeemed") throw new Error("Expected a redemption");
    const {
      model: { state },
    } = await load(tx, Position, joined.payload.position);
    if (state.status === "absent" || state.origin.kind !== "join") throw new Error("Missing group position");
    return {
      kind: "standing_join",
      topology: state.topology,
      text: `A session joined group ${state.origin.group} as ${state.key} with standing invite ${joined.stream.id}.`,
    } as const;
  });
  if (!notice) return;
  await host.tellPeople.tell(notice);
  await host.storage.transaction((tx) => clearDue(tx, { kind: "standing_join", stream: key }));
}
