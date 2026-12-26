import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BUILD,
  bound,
  created,
  delivery,
  LEAD,
  type MessageWorld,
  messageWorld,
  retired,
  SPARE,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import type { AckProcessing, AckReceipt } from "../delivery/delivery.ts";
import type { StoredEvent } from "../event/event.ts";
import type { InboxState } from "../inbox/inbox.ts";
import type { MailboxCaller } from "../mailbox-caller/mailbox-caller.ts";
import type { SendMessage } from "../message/message.ts";
import { instant } from "../time/time.ts";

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

function processing(overrides: Partial<AckProcessing> = {}): AckProcessing {
  return { ...receipt({ commandId: command("processing") }), ...overrides };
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

  it("tells a session of a position an apply retired to stop, with session_position_retired, appending nothing", async () => {
    await fetched(THE_WORKER);
    await world.given(created(SPARE, "worker"), retired(SPARE));

    expect(
      await world.ackReceipt(
        receipt({ caller: { kind: "position", position: SPARE, generation: 1 } }),
        sendingAt(7_000),
      ),
    ).toEqual({ ok: false, error: { code: "session_position_retired" } });
    expect(await acks()).toEqual([]);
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

  it("leaves the inbox's row acked, and records no handover, when the session given it receives it again", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));

    await world.receive(
      { topology: BUILD, caller: THE_WORKER, after: 0, returns: "passed_over" },
      sendingAt(8_000, "receive"),
    );

    expect((await world.log()).filter((event) => event.type === "DeliveryHandedOver")).toHaveLength(1);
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

// A delivery id no delivery of the workspace has is the caller's own text, which nothing checked: a token pasted where
// a delivery's id goes is one, since an authentication code has an id's shape (#403).
const PASTED = delivery("9f1c3e7a5b2d4f6081a3c5e7092b4d6f8a1c3e5b7d9f2a4c6e8b0d2f4a6c8e0b");

/** Every 16 characters of `text`, which a search for it looks for, as the CLI's search for a token does. */
function piecesOf(text: string): readonly string[] {
  return Array.from({ length: text.length - 15 }, (_, start) => text.slice(start, start + 16));
}

async function holdsAnyPiece(text: string): Promise<boolean> {
  const values = await world.everyValue();
  return values.some((value) => typeof value === "string" && piecesOf(text).some((piece) => value.includes(piece)));
}

describe("a refused ack of a delivery that does not exist", () => {
  beforeEach(async () => {
    await sent();
  });

  it.each([
    ["receipt", () => world.ackReceipt(receipt({ delivery: PASTED }), sendingAt(7_000))],
    ["processing", () => world.ackProcessing(processing({ delivery: PASTED }), sendingAt(7_000))],
  ])("keeps no part of the id it named, for a %s ack", async (_name, ack) => {
    expect(await ack()).toEqual({ ok: false, error: { code: "delivery_unknown" } });

    // The search can find what it looks for: the caller the refusal was judged for is stored with it.
    expect(await holdsAnyPiece(`"position":"${WORKER}"`)).toBe(true);
    expect(await holdsAnyPiece(PASTED)).toBe(false);
  });

  it("keeps the digest of the text `delivery:<id>`, as a value written out", async () => {
    await world.ackReceipt(receipt({ delivery: PASTED }), sendingAt(7_000));

    // The SHA-256 of "delivery:" and PASTED, from `sha256sum`, not from the code under test: hashing
    // other text would turn the retry of every refusal already stored into a throw.
    const [row] = await world.query("SELECT outcome FROM command_outcomes WHERE command_id = ?", [command("receipt")]);
    expect(JSON.parse(String(row?.outcome))).toEqual({
      kind: "error",
      error: {
        code: "delivery_unknown",
        caller: THE_WORKER,
        deliveryDigest: "c220b0bad40227a90b9eb002758bfc892a1fda0c39c986e880cb56106d3f919c",
      },
    });
  });

  it("keeps the id of a delivery that exists, in another mailbox", async () => {
    expect(await world.ackReceipt(receipt({ caller: THE_LEAD }), sendingAt(7_000))).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });

    const [row] = await world.query("SELECT outcome FROM command_outcomes WHERE command_id = ?", [command("receipt")]);
    expect(JSON.parse(String(row?.outcome))).toEqual({
      kind: "error",
      error: { code: "delivery_unknown", caller: THE_LEAD, delivery: "id-2" },
    });
  });

  it("answers a retry as the first call was answered, and appends nothing", async () => {
    await world.ackReceipt(receipt({ delivery: PASTED }), sendingAt(7_000));
    await world.ackProcessing(processing({ delivery: PASTED }), sendingAt(7_000));
    const log = await world.log();

    expect(await world.ackReceipt(receipt({ delivery: PASTED }), sendingAt(8_000))).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
    expect(await world.ackProcessing(processing({ delivery: PASTED }), sendingAt(8_000))).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
    expect(await world.log()).toEqual(log);
  });

  it.each([
    ["another delivery that does not exist", { delivery: delivery("id-9") }],
    ["a delivery that exists", { delivery: delivery("id-2") }],
    ["another caller", { delivery: PASTED, caller: THE_LEAD }],
  ])("throws when its command id comes again for %s", async (_name, overrides: Partial<AckReceipt>) => {
    await world.ackReceipt(receipt({ delivery: PASTED }), sendingAt(7_000));

    await expect(world.ackReceipt(receipt(overrides), sendingAt(8_000))).rejects.toThrow(
      "Command id receipt was handled for another ack, and sent again by",
    );
  });

  it.each([
    ["receipt", "AckReceipt"],
    ["processing", "AckProcessing"],
  ])(
    "answers a retry of a %s ack's refusal stored before #403, which keeps the id, as before",
    async (name, handler) => {
      // What an ack of a delivery that does not exist stored before #403: the id as the request gave it.
      await world.exec(
        "INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES (?, ?, ?, ?)",
        [
          command(name),
          handler,
          JSON.stringify({ kind: "error", error: { code: "delivery_unknown", caller: THE_WORKER, delivery: "id-9" } }),
          7_000,
        ],
      );
      const ack = name === "receipt" ? world.ackReceipt.bind(world) : world.ackProcessing.bind(world);
      const log = await world.log();

      expect(
        await ack({ ...receipt({ delivery: delivery("id-9") }), commandId: command(name) }, sendingAt(8_000)),
      ).toEqual({ ok: false, error: { code: "delivery_unknown" } });
      expect(await world.log()).toEqual(log);
      await expect(
        ack({ ...receipt({ delivery: PASTED }), commandId: command(name) }, sendingAt(8_000)),
      ).rejects.toThrow("was handled for another ack");
    },
  );
});

describe("acking processing", () => {
  beforeEach(async () => {
    await sent();
    await fetched(THE_WORKER);
  });

  it("records ProcessingAcked after the session's receipt, and the inbox shows it", async () => {
    await world.ackReceipt(receipt(), sendingAt(7_000));

    expect(await world.ackProcessing(processing(), sendingAt(8_000))).toEqual({
      ok: true,
      value: undefined,
    });

    expect((await acks()).at(-1)).toEqual({
      type: "ProcessingAcked",
      stream: { kind: "delivery", id: "id-2" },
      assertedBy: { kind: "position", id: WORKER },
      commandId: "processing",
      payload: { generation: 1 },
    });
    expect(await stateOf(THE_WORKER)).toEqual(["done"]);
  });

  it("refuses a processing ack with no receipt as delivery_receipt_not_acked, appending nothing", async () => {
    const log = await world.log();

    expect(await world.ackProcessing(processing(), sendingAt(8_000))).toEqual({
      ok: false,
      error: { code: "delivery_receipt_not_acked" },
    });
    expect(await world.log()).toEqual(log);
  });

  it("replays a refusal stored before #296, which also names the outcome it was judged with, as the bare refusal", async () => {
    await world.ackProcessing(processing(), sendingAt(8_000));
    const [row] = await world.query("SELECT outcome FROM command_outcomes WHERE command_name = 'AckProcessing'");
    if (typeof row?.outcome !== "string") throw new Error("Expected the refusal stored");
    const stored = z.looseObject({ error: z.record(z.string(), z.unknown()) }).parse(JSON.parse(row.outcome));
    expect(Object.hasOwn(stored.error, "outcome")).toBe(false);
    // What an ack refused before #296 stored: the outcome the caller sent, beside the caller and the delivery.
    const before = { ...stored, error: { ...stored.error, outcome: "finished" } };
    await world.exec("UPDATE command_outcomes SET outcome = ? WHERE command_name = 'AckProcessing'", [
      JSON.stringify(before),
    ]);
    const log = await world.log();

    expect(await world.ackProcessing(processing(), sendingAt(9_000))).toEqual({
      ok: false,
      error: { code: "delivery_receipt_not_acked" },
    });
    expect(await world.log()).toEqual(log);
  });

  it("refuses a processing ack under the next binding generation than the receipt's as delivery_receipt_not_acked", async () => {
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.given(bound(WORKER, 2));
    const next: MailboxCaller = { ...THE_WORKER, generation: 2 };

    expect(await world.ackProcessing(processing({ caller: next }), sendingAt(8_000))).toEqual({
      ok: false,
      error: { code: "delivery_receipt_not_acked" },
    });
    expect(await world.ackReceipt(receipt({ commandId: command("next"), caller: next }), sendingAt(9_000))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(
      await world.ackProcessing(processing({ commandId: command("next-processing"), caller: next }), sendingAt(10_000)),
    ).toEqual({ ok: true, value: undefined });
    expect((await acks()).map((each) => [each.type, each.payload])).toEqual([
      ["ReceiptAcked", { generation: 1 }],
      ["ReceiptAcked", { generation: 2 }],
      ["ProcessingAcked", { generation: 2 }],
    ]);
  });

  it("refuses every ack after the processing ack as delivery_processing_already_acked", async () => {
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.ackProcessing(processing(), sendingAt(8_000));
    await world.given(bound(WORKER, 2));
    const next: MailboxCaller = { ...THE_WORKER, generation: 2 };

    expect(
      await world.ackProcessing(processing({ commandId: command("again"), caller: next }), sendingAt(9_000)),
    ).toEqual({ ok: false, error: { code: "delivery_processing_already_acked" } });
    expect(await world.ackReceipt(receipt({ commandId: command("late"), caller: next }), sendingAt(9_000))).toEqual({
      ok: false,
      error: { code: "delivery_processing_already_acked" },
    });
    expect(await acks()).toHaveLength(2);
  });

  it("leaves the inbox's row processed, and appends nothing, when the processed delivery is received again", async () => {
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.ackProcessing(processing(), sendingAt(8_000));
    const log = await world.log();

    await world.receive(
      { topology: BUILD, caller: THE_WORKER, after: 0, returns: "passed_over" },
      sendingAt(9_000, "receive"),
    );

    expect(await world.log()).toEqual(log);
    expect(await stateOf(THE_WORKER)).toEqual(["done"]);
  });

  it.each([
    ["another position", "id-2", THE_LEAD],
    ["anyone, when there is no such delivery", "id-9", THE_WORKER],
  ])("refuses %s as delivery_unknown, appending nothing", async (_name, id, caller) => {
    await world.ackReceipt(receipt(), sendingAt(7_000));
    const log = await world.log();

    expect(await world.ackProcessing(processing({ delivery: delivery(id), caller }), sendingAt(8_000))).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
    expect(await world.log()).toEqual(log);
  });

  it("returns what the first call did on a retry, and throws on a retry for another delivery", async () => {
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.ackProcessing(processing(), sendingAt(8_000));
    const log = await world.log();

    expect(await world.ackProcessing(processing(), sendingAt(9_000))).toEqual({ ok: true, value: undefined });
    expect(await world.log()).toEqual(log);
    await expect(world.ackProcessing(processing({ delivery: delivery("id-9") }), sendingAt(9_000))).rejects.toThrow(
      "Command id processing was handled for another ack, and sent again by position position-2 in generation 1",
    );
  });

  it("returns ok and appends nothing for a retry of an ack stored as version 1, before #296", async () => {
    await world.ackReceipt(receipt(), sendingAt(7_000));
    // What a processing ack before #296 stored: the event at version 1 with its outcome, and the outcome kept
    // against its command id, the range of the one event it appended.
    await world.given({
      type: "ProcessingAcked",
      v: 1,
      stream: { kind: "delivery", id: "id-2" },
      assertedBy: { kind: "position", id: WORKER },
      occurredAt: made(instant(8_000)),
      commandId: command("processing"),
      payload: { outcome: "finished", generation: 1 },
    });
    const acked = (await world.log()).at(-1);
    if (acked?.type !== "ProcessingAcked" || acked.v !== 1) throw new Error("Expected the version 1 ack given");
    await world.exec(
      "INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES (?, 'AckProcessing', ?, ?)",
      ["processing", JSON.stringify({ kind: "events", first: acked.sequence, last: acked.sequence }), 8_000],
    );
    const log = await world.log();

    expect(await world.ackProcessing(processing(), sendingAt(9_000))).toEqual({ ok: true, value: undefined });
    expect(await world.log()).toEqual(log);
  });

  it.each<[string, Partial<AckProcessing>]>([
    ["another delivery", { delivery: delivery("id-9") }],
    ["another caller", { caller: THE_LEAD }],
  ])("throws on a refusal's command id sent again with %s", async (_name, overrides: Partial<AckProcessing>) => {
    await world.ackProcessing(processing(), sendingAt(8_000));

    await expect(world.ackProcessing(processing(overrides), sendingAt(9_000))).rejects.toThrow(
      "Command id processing was handled for another ack",
    );
  });

  it("throws on a receipt's command id sent again as a processing ack", async () => {
    await world.ackReceipt(receipt(), sendingAt(7_000));

    await expect(world.ackProcessing(processing({ commandId: command("receipt") }), sendingAt(8_000))).rejects.toThrow(
      "Command id receipt was used for AckReceipt and again for AckProcessing",
    );
  });
});

describe("a person's processing ack", () => {
  beforeEach(async () => {
    await sent(send(TO_OWNERS));
    await fetched(ADA);
  });

  it("needs the person's receipt, and records the ack asserted by the person, with no generation", async () => {
    expect(await world.ackProcessing(processing({ caller: ADA }), sendingAt(7_000))).toEqual({
      ok: false,
      error: { code: "delivery_receipt_not_acked" },
    });

    await world.ackReceipt(receipt({ caller: ADA }), sendingAt(8_000));

    expect(
      await world.ackProcessing(processing({ commandId: command("after"), caller: ADA }), sendingAt(9_000)),
    ).toEqual({ ok: true, value: undefined });
    expect((await acks()).at(-1)).toMatchObject({
      type: "ProcessingAcked",
      assertedBy: { kind: "person", id: "ada" },
      payload: {},
    });
    expect(await stateOf(ADA)).toEqual(["done"]);
  });
});

describe("a handover recorded only when it adds a fact (#417)", () => {
  const NEXT: MailboxCaller = { ...THE_WORKER, generation: 2 };

  function receiving(caller: MailboxCaller) {
    return { topology: BUILD, caller, after: 0, returns: "passed_over" } as const;
  }

  /** The handovers in the log, as which session was given which delivery. */
  async function given(): Promise<readonly unknown[]> {
    return (await world.log())
      .filter((event) => event.type === "DeliveryHandedOver")
      .map(({ stream, payload }) => [stream.id, payload]);
  }

  beforeEach(async () => {
    await sent();
  });

  it("writes no event and stores no outcome for a session paging twice through mail it is done with, and answers it the same", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.ackProcessing(processing(), sendingAt(8_000));
    const log = await world.log();
    const outcomes = await world.outcomes();

    const first = await world.receive(receiving(THE_WORKER), sendingAt(9_000, "first"));
    const second = await world.receive(receiving(THE_WORKER), sendingAt(10_000, "second"));

    expect(first).toEqual(second);
    expect(first).toMatchObject({ ok: true, value: { notices: [{ delivery: "id-2" }] } });
    expect(await world.log()).toEqual(log);
    expect(await world.outcomes()).toEqual(outcomes);
  });

  it("records the handover to a later session once, when the earlier session acked receipt first", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.given(bound(WORKER, 2));

    await world.receive(receiving(NEXT), sendingAt(8_000, "receive"));
    await world.receive(receiving(NEXT), sendingAt(9_000, "again"));

    expect(await given()).toEqual([
      ["id-2", { route: "fetch", generation: 1 }],
      ["id-2", { route: "receive", generation: 2 }],
    ]);
    expect(await world.ackReceipt(receipt({ commandId: command("later"), caller: NEXT }), sendingAt(10_000))).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("records the handover to a later session once, when the later session came before any receipt", async () => {
    await fetched(THE_WORKER);
    await world.given(bound(WORKER, 2));

    await world.receive(receiving(NEXT), sendingAt(7_000, "receive"));
    await world.receive(receiving(NEXT), sendingAt(8_000, "again"));

    expect(await given()).toEqual([
      ["id-2", { route: "fetch", generation: 1 }],
      ["id-2", { route: "receive", generation: 2 }],
    ]);
    expect(await world.ackReceipt(receipt(), sendingAt(9_000))).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(await world.ackReceipt(receipt({ commandId: command("later"), caller: NEXT }), sendingAt(10_000))).toEqual({
      ok: true,
      value: undefined,
    });
    expect((await acks()).map((each) => each.payload)).toEqual([{ generation: 2 }]);
  });

  it("still refuses a replaced session that receives or fetches mail it was given, appending nothing", async () => {
    await fetched(THE_WORKER);
    await world.ackReceipt(receipt(), sendingAt(7_000));
    await world.given(bound(WORKER, 2));
    const log = await world.log();

    expect(await world.receive(receiving(THE_WORKER), sendingAt(8_000, "receive"))).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(
      await world.fetch(
        { topology: BUILD, caller: THE_WORKER, delivery: delivery("id-2") },
        sendingAt(9_000, "fetch-again"),
      ),
    ).toEqual({ ok: false, error: { code: "mailbox_session_not_current" } });
    expect(await world.log()).toEqual(log);
  });

  it("records a person's handover once, however often they receive it", async () => {
    const owners = await world.send(send({ ...TO_OWNERS, commandId: command("owners") }), sendingAt(5_500, "owners"));
    if (!owners.ok) throw new Error(`The send was refused: ${owners.error.code}`);

    await world.receive(receiving(ADA), sendingAt(7_000, "receive"));
    await world.receive(receiving(ADA), sendingAt(8_000, "again"));

    expect(await given()).toEqual([["owners-2", { route: "receive" }]]);
  });
});
