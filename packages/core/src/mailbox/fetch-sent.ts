import { Delivery, type GivenReturnReason } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { ModelLoader } from "../handler/handler.ts";
import type { InboxState } from "../inbox/inbox.ts";
import { judgeCaller, type MailboxCaller, readCaller } from "../mailbox-caller/mailbox-caller.ts";
import { Message, type MessageStoredPayload } from "../message/message.ts";
import type { MessageId } from "../message-id/message-id.ts";
import { type DeliveryRecipient, sameSender } from "../message-party/message-party.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey, TopologyName } from "../topology-document/topology-names.ts";
import type { ListSentError, MailboxHost, Names } from "./mailbox.ts";

export type FetchSent = {
  readonly caller: MailboxCaller;
  readonly topology: TopologyName;
  readonly message: MessageId;
};

type DeliveryView = {
  readonly delivery: DeliveryId;
  readonly recipient: DeliveryRecipient;
  readonly recipientKey?: PositionKey;
  readonly collectBy?: Instant;
} & (
  | { readonly state: InboxState }
  | { readonly state: "returned"; readonly reason: GivenReturnReason; readonly taken: boolean }
);

export type FetchedSent = Pick<MessageStoredPayload, "to" | "kind" | "reference"> & {
  readonly message: MessageId;
  readonly deliveries: readonly DeliveryView[];
};

/**
 * The message fixes the membership and order. Read each delivery's last recorded
 * state in this transaction, even when a return is due but has not been written.
 * A person can hold roles in several topologies, so identity alone is insufficient.
 */
export async function fetchSent(
  host: MailboxHost,
  call: { readonly request: FetchSent; readonly names?: Names; readonly readsDeadline?: boolean },
): Promise<Result<FetchedSent, ListSentError>> {
  const { caller, topology, message } = call.request;
  return host.storage.transaction(async (tx) => {
    const models: ModelLoader = { load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) };
    const judged = judgeCaller({ caller, topology, reading: await readCaller(models, { caller, topology }) });
    if (!judged.ok) return judged;
    const { state } = (await load(tx, Message, message)).model;
    // sameSender compares positions across generations for send retries. This
    // view belongs exclusively to the generation that made the original send.
    if (
      state.status === "absent" ||
      !sameSender(state.sender, caller) ||
      (state.sender.kind === "position" &&
        (caller.kind !== "position" || state.sender.generation !== caller.generation)) ||
      (state.stamp === undefined
        ? state.deliveries.some((entry) => entry.stamp.topology !== topology)
        : state.stamp.topology !== topology)
    )
      return err({ code: "delivery_unknown" });
    const deliveries: DeliveryView[] = [];
    for (const { delivery, recipient } of state.deliveries) {
      const { state: current } = (await load(tx, Delivery, delivery)).model;
      if (current.status === "absent" || current.message !== message)
        throw new Error("Missing delivery of a stored message");
      const returned = current.status === "returned" ? current.returned : undefined;
      // A group position addressed without a generation can record one on return.
      const target: DeliveryRecipient =
        returned?.kind === "group_position"
          ? { kind: "session", position: returned.position, generation: returned.generation }
          : recipient;
      let recipientKey: PositionKey | undefined;
      if (call.names === "given" && target.kind !== "person") {
        const { state: position } = (await load(tx, Position, target.position)).model;
        if (position.status === "absent") throw new Error("Missing position of a stored delivery");
        recipientKey = position.key;
      }
      const waiting = current.status === "created" || current.status === "handed_over";
      deliveries.push({
        ...(call.readsDeadline && waiting && current.collectBy !== undefined ? { collectBy: current.collectBy } : {}),
        delivery,
        recipient: target,
        ...(recipientKey === undefined ? {} : { recipientKey }),
        ...(current.status === "returned"
          ? {
              state: "returned",
              reason: current.returned.reason,
              taken: current.returned.kind !== "position" && current.returned.taken,
            }
          : { state: current.status === "processing_acked" ? "done" : current.status }),
      });
    }
    return ok({
      message,
      to: state.to,
      kind: state.kind,
      ...(state.reference === undefined ? {} : { reference: state.reference }),
      deliveries,
    });
  });
}
