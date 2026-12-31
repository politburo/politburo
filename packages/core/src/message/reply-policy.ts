import type { AuthorityStamp } from "../authority/authority.ts";
import { type AckReceipt, Delivery, type DeliveryEvent, type ReceiptAckError } from "../delivery/delivery.ts";
import type { StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { ModelLoader, Policy } from "../handler/handler.ts";
import { callerStream, readCaller } from "../mailbox-caller/mailbox-caller.ts";
import type { MessageSender } from "../message-party/message-party.ts";
import type { EventBody } from "../model/model.ts";
import { err, ok, type Result } from "../result/result.ts";
import { Message, type MessageEvent } from "./message.ts";

/** The reply handler and its policy each load these streams in their own declared scope. */
export function sourceStreams(source: AckReceipt): readonly StreamRef[] {
  return [callerStream(source.caller, source.topology), Delivery.stream(source.delivery)];
}

/** Judge the source before sending. Repeat in the policy so only it writes the source. */
export async function replySource(
  models: ModelLoader,
  source: AckReceipt,
  context: CallContext,
): Promise<
  Result<
    { readonly events: readonly DeliveryEvent[]; readonly sender: MessageSender; readonly stamp: AuthorityStamp },
    ReceiptAckError
  >
> {
  const reading = await readCaller(models, source);
  const { model } = await models.load(Delivery, source.delivery);
  const received = model.receiveForReply({ ...source, route: "reply" }, reading, context);
  if (!received.ok) return received;
  const { state } = model;
  if (state.status === "absent") throw new Error("An absent delivery was received");
  if (state.stamp.topology !== source.topology) return err({ code: "delivery_unknown" } as const);
  return ok({ events: received.value, sender: state.sender, stamp: state.stamp });
}

/** Only MessageStored triggers this policy. No source id needs to enter the message event. */
export function receiveSource(source: AckReceipt): Policy<EventBody<MessageEvent>> {
  return {
    name: "ReceiveReplySource",
    source: Message,
    streams: () => ({ reads: sourceStreams(source), writes: [Delivery.stream(source.delivery)] }),
    async decide(models, _event, context) {
      const result = await replySource(models, source, context);
      return result.ok ? ok(result.value.events) : result;
    },
  };
}
