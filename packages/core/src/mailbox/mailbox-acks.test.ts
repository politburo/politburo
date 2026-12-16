import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD,
  bound,
  created,
  delivery,
  LEAD,
  type MessageWorld,
  messageWorld,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound } from "../../test-support/topology/topology-world.ts";
import type { AckReceipt } from "../delivery/delivery.ts";
import type { StoredEvent } from "../event/event.ts";
import type { InboxState } from "../inbox/inbox.ts";
import type { MailboxCaller } from "../mailbox-caller/mailbox-caller.ts";
import type { SendMessage } from "../message/message.ts";

// Given a topology, its positions, their sessions and its owner, mail sent to
// them and handed over, when a mailbox's owner acks, then the result, the
// acks in the log, the outcomes stored and the inbox.

let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld();
  await world.given(
    teamApplied(),
    created(LEAD, "lead"),
    created(WORKER, "worker"),
    firstOwnerBound("ada"),
    bound(LEAD, 1),
    bound(WORKER, 1),
  );
});
afterEach(() => world.dispose());

const THE_WORKER: MailboxCaller = { kind: "position", position: WORKER, generation: 1 };
const THE_LEAD: MailboxCaller = { kind: "position", position: LEAD, generation: 1 };
const ADA: MailboxCaller = { kind: "person", person: "ada" };

/** The lead, in its first session, directs the worker: the delivery is `id-2`. */
function send(overrides: Partial<SendMessage> = {}): SendMessage {
  return {
    commandId: command("send"),
    topology: BUILD,
    sender: { kind: "position", position: LEAD, generation: 1 },
    to: { kind: "position", position: WORKER },
    kind: "direct",
    body: "Pick up the flaky test next.",
    ...overrides,
  };
}

const TO_OWNERS: Partial<SendMessage> = { to: { kind: "person_role", role: "owner" }, kind: "inform" };

async function sent(message: SendMessage = send()): Promise<void> {
  const result = await world.send(message, sendingAt(5_000));
  if (!result.ok) throw new Error(`The send was refused: ${result.error.code}`);
}

/** The caller fetches `id-2`, handing it over. */
async function fetched(caller: MailboxCaller): Promise<void> {
  const result = await world.fetch({ topology: BUILD, caller, delivery: delivery("id-2") }, sendingAt(6_000, "fetch"));
  if (!result.ok) throw new Error(`The fetch was refused: ${result.error.code}`);
}

function receipt(overrides: Partial<AckReceipt> = {}): AckReceipt {
  return {
    commandId: command("receipt"),
    delivery: delivery("id-2"),
    topology: BUILD,
    caller: THE_WORKER,
    ...overrides,
  };
}

/** The acks in the log, as which delivery, by whom, by which command, with what. */
async function acks(): Promise<
  readonly Pick<StoredEvent, "type" | "stream" | "assertedBy" | "commandId" | "payload">[]
> {
  return (await world.log())
    .filter((event) => event.type === "ReceiptAcked" || event.type === "ProcessingAcked")
    .map(({ type, stream, assertedBy, commandId, payload }) => ({ type, stream, assertedBy, commandId, payload }));
}

async function stateOf(mailbox: MailboxCaller): Promise<readonly InboxState[]> {
  const page = await world.inbox(
    mailbox.kind === "position"
      ? { kind: "position", position: mailbox.position }
      : { kind: "person", person: mailbox.person },
  );
  return page.entries.map((entry) => entry.state);
}

describe("acking receipt", () => {
  beforeEach(async () => {
    await sent();
  });

  it("records ReceiptAcked once the delivery is handed over, asserted by the position, and the inbox shows it", async () => {
    await fetched(THE_WORKER);

    expect(await world.ackReceipt(receipt(), sendingAt(7_000, "unused"))).toEqual({ ok: true, value: undefined });

    expect(await acks()).toEqual([
      {
        type: "ReceiptAcked",
        stream: { kind: "delivery", id: "id-2" },
        assertedBy: { kind: "position", id: WORKER },
        commandId: "receipt",
        payload: { generation: 1 },
      },
    ]);
    expect((await world.log()).at(-1)).toMatchObject({ occurredAt: 7_000, recordedAt: 7_000 });
    expect(await stateOf(THE_WORKER)).toEqual(["receipt_acked"]);
    expect((await world.outcomes()).filter((row) => row.command_name === "AckReceipt")).toEqual([
      expect.objectContaining({ command_id: "receipt" }),
    ]);
  });

  it("refuses a delivery never handed over as delivery_not_handed_over, appending nothing", async () => {
    const log = await world.log();

    expect(await world.ackReceipt(receipt(), sendingAt(7_000))).toEqual({
      ok: false,
      error: { code: "delivery_not_handed_over" },
    });
    expect(await world.log()).toEqual(log);
    expect(await stateOf(THE_WORKER)).toEqual(["created"]);
  });

  it("refuses a second receipt from the same session as delivery_receipt_already_acked", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));

    expect(await world.ackReceipt(receipt({ commandId: command("again") }), sendingAt(8_000))).toEqual({
      ok: false,
      error: { code: "delivery_receipt_already_acked" },
    });
    expect(await acks()).toHaveLength(1);
  });

  it("records a later session's receipt on a delivery an earlier session acked", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.given(bound(WORKER, 2));

    const later = await world.ackReceipt(
      receipt({ commandId: command("later"), caller: { ...THE_WORKER, generation: 2 } }),
      sendingAt(8_000),
    );

    expect(later).toEqual({ ok: true, value: undefined });
    expect((await acks()).map((each) => each.payload)).toEqual([{ generation: 1 }, { generation: 2 }]);
    expect(await stateOf(THE_WORKER)).toEqual(["receipt_acked"]);
  });

  it("refuses an earlier session as mailbox_session_not_current", async () => {
    await fetched(THE_WORKER);
    await world.given(bound(WORKER, 2));

    expect(await world.ackReceipt(receipt(), sendingAt(7_000))).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(await acks()).toEqual([]);
  });

  it.each([
    ["another position", "id-2", THE_LEAD],
    ["a person", "id-2", ADA],
    ["anyone, when there is no such delivery", "id-9", THE_WORKER],
  ])("refuses %s as delivery_unknown, appending nothing", async (_name, id, caller) => {
    await fetched(THE_WORKER);
    const log = await world.log();

    expect(await world.ackReceipt(receipt({ delivery: delivery(id), caller }), sendingAt(7_000))).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
    expect(await world.log()).toEqual(log);
  });

  it("leaves the inbox's row acked when the delivery is handed over again", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));

    await world.receive({ topology: BUILD, caller: THE_WORKER, after: 0 }, sendingAt(8_000, "receive"));

    expect((await world.log()).filter((event) => event.type === "DeliveryHandedOver")).toHaveLength(2);
    expect(await stateOf(THE_WORKER)).toEqual(["receipt_acked"]);
  });
});

describe("a person's receipt", () => {
  it("is asserted by the person, with no generation", async () => {
    await sent(send(TO_OWNERS));
    await fetched(ADA);

    expect(await world.ackReceipt(receipt({ caller: ADA }), sendingAt(7_000))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await acks()).toEqual([expect.objectContaining({ assertedBy: { kind: "person", id: "ada" }, payload: {} })]);
    expect(await stateOf(ADA)).toEqual(["receipt_acked"]);
    expect(await world.ackReceipt(receipt({ commandId: command("again"), caller: ADA }), sendingAt(8_000))).toEqual({
      ok: false,
      error: { code: "delivery_receipt_already_acked" },
    });
  });
});

describe("a retried receipt", () => {
  beforeEach(async () => {
    await sent();
  });

  it("returns what the first call did and appends nothing, for an ack and for a refusal", async () => {
    expect(await world.ackReceipt(receipt({ commandId: command("early") }), sendingAt(7_000))).toEqual({
      ok: false,
      error: { code: "delivery_not_handed_over" },
    });
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(8_000));
    const log = await world.log();

    expect(await world.ackReceipt(receipt(), sendingAt(9_000))).toEqual({ ok: true, value: undefined });
    expect(await world.ackReceipt(receipt({ commandId: command("early") }), sendingAt(9_000))).toEqual({
      ok: false,
      error: { code: "delivery_not_handed_over" },
    });
    expect(await world.log()).toEqual(log);
  });

  it.each([
    ["another position", { caller: THE_LEAD }],
    ["a later session of the same position", { caller: { ...THE_WORKER, generation: 2 } }],
    ["a person", { caller: ADA }],
    ["the same caller for another delivery", { delivery: delivery("id-9") }],
  ])("throws when %s sends a recorded ack's command id again", async (_name, overrides: Partial<AckReceipt>) => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));

    await expect(world.ackReceipt(receipt(overrides), sendingAt(8_000))).rejects.toThrow(
      "Command id receipt was handled for another ack, and sent again by",
    );
  });

  it.each([
    ["another position", { caller: THE_LEAD }],
    ["a later session of the same position", { caller: { ...THE_WORKER, generation: 2 } }],
    ["the same caller for another delivery", { delivery: delivery("id-9") }],
  ])("throws when %s sends a refusal's command id again", async (_name, overrides: Partial<AckReceipt>) => {
    await world.ackReceipt(receipt(), sendingAt(7_000));

    await expect(world.ackReceipt(receipt(overrides), sendingAt(8_000))).rejects.toThrow(
      "Command id receipt was handled for another ack, and sent again by",
    );
  });

  it("names the caller and not the first ack's in what it throws", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));

    await expect(world.ackReceipt(receipt({ caller: THE_LEAD }), sendingAt(8_000))).rejects.toThrow(
      /sent again by position position-1 in generation 1$/,
    );
  });
});
