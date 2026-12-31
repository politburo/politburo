import { expect, it } from "vitest";
import {
  BUILD,
  bound,
  created,
  LEAD,
  messageWorld,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { load } from "../model/model.ts";
import { replySource } from "./reply-policy.ts";

it("judges the missing handover and receipt without appending either during the reply decision", async () => {
  const world = messageWorld();
  try {
    await world.given(
      teamApplied(),
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      firstOwnerBound("owner"),
      bound(LEAD, 1),
      bound(WORKER, 1),
    );
    const sender = { kind: "position", position: LEAD, generation: 1 } as const;
    const sent = await world.send(
      {
        commandId: command("source"),
        topology: BUILD,
        sender,
        to: { kind: "position", position: WORKER },
        kind: "direct",
        body: "What changed?",
      },
      sendingAt(5000),
    );
    if (!sent.ok) throw new Error(sent.error.code);
    const before = await world.log();
    const source = {
      commandId: command("reply"),
      topology: BUILD,
      caller: { kind: "position", position: WORKER, generation: 1 },
      delivery: made(deliveryId("id-2")),
    } as const;
    const judged = await world.inTransaction((_, tx) =>
      replySource({ load: (model, id) => load(tx, model, id), readIndex: (read) => read(tx) }, source, sendingAt(6000)),
    );
    expect(judged).toMatchObject({
      ok: true,
      value: {
        sender,
        events: [
          { type: "DeliveryHandedOver", v: 2, commandId: "reply", payload: { generation: 1, route: "reply" } },
          { type: "ReceiptAcked", commandId: "reply", payload: { generation: 1 } },
        ],
      },
    });
    expect(await world.log()).toEqual(before);
  } finally {
    world.dispose();
  }
});
