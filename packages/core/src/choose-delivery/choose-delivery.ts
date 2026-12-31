import { z } from "zod";
import { Delivery, type HandOverDelivery, type HandOverError } from "../delivery/delivery.ts";
import { countDeliveries } from "../delivery/delivery-counts.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { callerStream, judgeCaller, readCaller } from "../mailbox-caller/mailbox-caller.ts";
import { err, ok, type Result } from "../result/result.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";

/** One deliberate action by a person, including one displayed copy in a bulk receipt. */
export type ChooseDelivery = HandOverDelivery & {
  readonly caller: { readonly kind: "person"; readonly person: string };
  /** The displayed stamp. The inherited topology names a current role for mailbox access. */
  readonly expectedTopology: HandOverDelivery["topology"];
  readonly route: "choose" | "mark_received";
};

export type ChooseDeliveryError = HandOverError | { readonly code: "choose_request_changed" };

const codes: { readonly [Code in ChooseDeliveryError["code"]]: Code } = {
  mailbox_unknown: "mailbox_unknown",
  mailbox_session_not_current: "mailbox_session_not_current",
  session_position_retired: "session_position_retired",
  delivery_unknown: "delivery_unknown",
  delivery_collection_expired: "delivery_collection_expired",
  choose_request_changed: "choose_request_changed",
};

const handler: Handler<ChooseDelivery, ChooseDeliveryError> = {
  name: "ChooseDelivery",
  error: z.strictObject({ code: z.enum(codes) }),
  // Reopening mail can succeed with no event. Bind the outcome even then.
  request: {
    fingerprint: ({ caller, topology, expectedTopology, delivery, route }) =>
      sha256Hex(JSON.stringify(["chooseDelivery", caller.person, topology, expectedTopology, delivery, route])),
    changed: () => ({ code: "choose_request_changed" }),
  },
  streams: ({ caller, topology, delivery }) => ({
    reads: [callerStream(caller, topology), Delivery.stream(delivery)],
    writes: [Delivery.stream(delivery)],
  }),
  async decide(models, command, context) {
    const reading = await readCaller(models, command);
    const access = judgeCaller({ ...command, reading });
    if (!access.ok) return access;
    const { model } = await models.load(Delivery, command.delivery);
    // A current role admits the whole mailbox. Check the displayed row independently.
    if (model.state.status === "absent" || model.state.stamp.topology !== command.expectedTopology)
      return err({ code: "delivery_unknown" });
    // As for a reply, decide the handover and receipt together, preserving a prior receipt or processing ack.
    return model.receiveForReply(command, reading, context);
  },
  async judgeRetry(models, command) {
    return judgeCaller({ ...command, reading: await readCaller(models, command) });
  },
  async writeIndexes(tx, { events }) {
    await countDeliveries(tx, events, "append");
  },
};

/** Give each action its own scoped command id and keep it on retry. Never call on a page read. */
export async function chooseDelivery(
  host: Pick<Host, "storage">,
  call: { readonly command: ChooseDelivery; readonly context: CallContext },
): Promise<Result<void, ChooseDeliveryError>> {
  const result = await handle(host.storage, { handler, command: call.command, context: call.context });
  return result.ok ? ok(undefined) : result;
}
