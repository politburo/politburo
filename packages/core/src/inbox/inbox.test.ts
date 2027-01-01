import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD,
  bound,
  type Core,
  created,
  delivery,
  deliveryCreated,
  LEAD,
  type MessageWorld,
  messageWorld,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { olderMigrations } from "../../test-support/older-migrations.ts";
import { command, firstOwnerBound, GIVEN_AT, made } from "../../test-support/topology/topology-world.ts";
import type { DeliveryEvent } from "../delivery/delivery.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import type { StoredEvent } from "../event/event.ts";
import type { SendMessage } from "../message/message.ts";
import type { DeliveryRecipient } from "../message-party/message-party.ts";
import type { EventBody } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { Projector } from "../projection/projection.ts";
import type { RoleBound } from "../role-bindings/role-bindings.ts";
import type { SqlValue, StorageTransaction } from "../storage/storage.ts";
import { type Instant, instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  countGoingBack,
  countOpenDeliveries,
  type InboxEntry,
  type InboxPage,
  type InboxState,
  lastCursor,
  type Mailbox,
  type OpenDirective,
  type ReturnEntry,
  type ReturnPage,
  readGoingBack,
  readOpenDirectives,
  readReturns,
  readSent,
  readUnacked,
  readUnread,
  type SentPage,
  type UnackedRead,
  type Unread,
} from "./inbox.ts";

// Given a topology, its positions and its owners, when messages are sent or
// delivery events are projected, then what each mailbox lists, page by page,
// and what a rebuild gives back.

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

/** How many events the world is given before each test. */
const GIVEN = 6;
const BODY = "Ship the release notes by noon.";

const LEADS = { kind: "position", position: LEAD } as const satisfies Mailbox;
const WORKERS = { kind: "position", position: WORKER } as const satisfies Mailbox;
const WORKER_ENDED = { kind: "position_ended", position: WORKER } as const;
const ADAS: Mailbox = { kind: "person", person: "ada" };

/** The lead, in its first session, directs the worker. */
function send(overrides: Partial<SendMessage> = {}): SendMessage {
  return {
    commandId: command("send"),
    topology: BUILD,
    sender: { kind: "position", position: LEAD, generation: 1 },
    to: { kind: "position", position: WORKER },
    kind: "direct",
    body: BODY,
    ...overrides,
  };
}

const workerInformsLead = (id: string): SendMessage =>
  send({
    commandId: command(id),
    sender: { kind: "position", position: WORKER, generation: 1 },
    to: { kind: "position", position: LEAD },
    kind: "inform",
  });

const adaDirectsWorker = (id: string): SendMessage =>
  send({ commandId: command(id), sender: { kind: "person", person: "ada" } });

const leadInformsOwners = (id: string): SendMessage =>
  send({ commandId: command(id), to: { kind: "person_role", role: "owner" }, kind: "inform" });

/** An owner binding another person as an owner of `build`. */
function ownerBound(person: string): RoleBound {
  return {
    type: "RoleBound",
    v: 1,
    stream: { kind: "role-bindings", id: "build" },
    assertedBy: { kind: "person", id: "ada" },
    occurredAt: made(instant(700)),
    commandId: command(`bind-${person}`),
    payload: { person, role: "owner", boundBy: { kind: "person", id: "ada" } },
  };
}

async function sent(message: SendMessage, prefix: string, at = 5_000): Promise<readonly string[]> {
  const result = await world.send(message, sendingAt(at, prefix));
  if (!result.ok) throw new Error(`The send was refused: ${result.error.code}`);
  return result.value.deliveries;
}

/** The sequence number the log gave a delivery's DeliveryCreated. */
async function cursorOf(id: string): Promise<number> {
  const event = (await world.log()).find((each) => each.type === "DeliveryCreated" && each.stream.id === id);
  if (event === undefined) throw new Error(`No DeliveryCreated for ${id}`);
  return event.sequence;
}

const ids = (page: InboxPage): readonly string[] => page.entries.map((entry) => entry.delivery);

describe("a delivery in its recipient's mailbox", () => {
  it("is listed straight after the send, as its DeliveryCreated records it", async () => {
    const reference = "https://example.com/pulls/7";
    await world.send(send({ reference }), sendingAt(5_000));

    const [, created] = (await world.log()).slice(GIVEN);
    expect(created?.type).toBe("DeliveryCreated");
    expect(await world.inbox(WORKERS)).toEqual({
      entries: [
        {
          cursor: GIVEN + 2,
          delivery: "id-2",
          message: "id-1",
          recipient: { kind: "position", position: WORKER },
          sender: { kind: "position", position: LEAD, generation: 1 },
          kind: "direct",
          bodyBytes: BODY.length,
          reference,
          createdAt: 5_000,
          state: "created",
        },
      ],
      next: GIVEN + 2,
    });
  });

  it("has no reference when its message has none", async () => {
    await world.send(send(), sendingAt(5_000));

    const [entry] = (await world.inbox(WORKERS)).entries;
    expect(entry?.delivery).toBe("id-2");
    expect(entry !== undefined && Object.hasOwn(entry, "reference")).toBe(false);
  });

  it("is in no other mailbox: not the sender's, and not a person's", async () => {
    await world.send(send(), sendingAt(5_000));

    expect(await world.inbox(LEADS)).toEqual({ entries: [], next: 0 });
    expect(await world.inbox(ADAS)).toEqual({ entries: [], next: 0 });
  });

  it("is not made by a refused send", async () => {
    const refused = await world.send(
      send({ sender: { kind: "position", position: WORKER, generation: 1 }, to: { kind: "position", position: LEAD } }),
      sendingAt(5_000),
    );

    expect(refused).toEqual({ ok: false, error: expect.objectContaining({ code: "send_not_authorised" }) });
    expect(await world.inbox(LEADS)).toEqual({ entries: [], next: 0 });
  });

  it("is written in the send's transaction: a projection that throws stores nothing of the send", async () => {
    // A row already at the sequence the send's DeliveryCreated will take makes the projector's insert throw.
    await world.exec(
      `INSERT INTO inbox (sequence, delivery_id, mailbox, message_id, recipient, sender, kind, body_bytes, reference, created_at, state)
VALUES (?, 'stray', '["position","position-9"]', 'stray', '{}', '{}', 'direct', 0, NULL, 0, 'created')`,
      [GIVEN + 2],
    );

    await expect(world.send(send(), sendingAt(5_000))).rejects.toThrow();
    expect(await world.log()).toHaveLength(GIVEN);
    expect(await world.bodies()).toEqual([]);
    expect(await world.outcomes()).toEqual([]);

    await world.exec("DELETE FROM inbox", []);
    expect(await sent(send(), "id")).toEqual(["id-2"]);
    expect(ids(await world.inbox(WORKERS))).toEqual(["id-2"]);
  });
});

describe("a page of a mailbox", () => {
  it("lists its deliveries in the order of their DeliveryCreated, whoever sent them", async () => {
    const [first] = await sent(send({ commandId: command("a") }), "a");
    const [second] = await sent(adaDirectsWorker("b"), "b");
    await sent(workerInformsLead("c"), "c");
    const [third] = await sent(send({ commandId: command("d") }), "d");

    const page = await world.inbox(WORKERS);
    expect(ids(page)).toEqual([first, second, third]);
    expect(page.entries.map((entry) => entry.cursor)).toEqual([
      await cursorOf("a-2"),
      await cursorOf("b-2"),
      await cursorOf("d-2"),
    ]);
    expect(page.next).toBe(await cursorOf("d-2"));
    expect(page.entries[1]?.sender).toEqual({ kind: "person", person: "ada" });
  });

  it("lists the deliveries after the cursor given, and an empty page keeps the cursor", async () => {
    await sent(send({ commandId: command("a") }), "a");
    await sent(adaDirectsWorker("b"), "b");
    await sent(send({ commandId: command("d") }), "d");
    const [first, , third] = (await world.inbox(WORKERS)).entries;
    if (first === undefined || third === undefined) throw new Error("Three deliveries expected");

    expect(ids(await world.inbox(WORKERS, { after: first.cursor }))).toEqual(["b-2", "d-2"]);
    expect(await world.inbox(WORKERS, { after: third.cursor })).toEqual({ entries: [], next: third.cursor });
  });

  it("is the same from an old cursor after more mail has come", async () => {
    await sent(send({ commandId: command("a") }), "a");
    const before = await world.inbox(WORKERS);

    await sent(adaDirectsWorker("b"), "b");

    const after = await world.inbox(WORKERS);
    expect(after.entries.slice(0, before.entries.length)).toEqual(before.entries);
    expect(ids(after)).toEqual(["a-2", "b-2"]);
  });

  describe("with 101 deliveries in the mailbox", () => {
    beforeEach(async () => {
      await world.given(
        ...Array.from({ length: 101 }, (_, index) =>
          deliveryCreated(`d-${index + 1}`, { kind: "position", position: WORKER }),
        ),
      );
      await rebuildOnNextOpen();
    });

    it("holds at most 100, and the next page holds the 101st", async () => {
      const full = await world.inbox(WORKERS, { limit: 100 });
      expect(full.entries).toHaveLength(100);
      expect(full.entries.at(-1)?.delivery).toBe("d-100");
      expect(full.next).toBe(GIVEN + 100);

      expect(await world.inbox(WORKERS, { after: full.next, limit: 100 })).toEqual({
        entries: [expect.objectContaining({ delivery: "d-101", cursor: GIVEN + 101 })],
        next: GIVEN + 101,
      });
    });

    it("holds as many as the limit asks for", async () => {
      expect(ids(await world.inbox(WORKERS, { limit: 1 }))).toEqual(["d-1"]);
      expect(await world.inbox(WORKERS, { after: GIVEN + 1, limit: 2 })).toEqual({
        entries: [expect.objectContaining({ delivery: "d-2" }), expect.objectContaining({ delivery: "d-3" })],
        next: GIVEN + 3,
      });
    });
  });

  it.each([101, 0, -1, 1.5, Number.NaN])("refuses a limit of %d", async (limit) => {
    await expect(world.inbox(WORKERS, { limit })).rejects.toThrow(/Inbox limit out of range/);
  });

  it("reads from the largest cursor there is", async () => {
    await sent(send(), "id");

    expect(await world.inbox(WORKERS, { after: Number.MAX_SAFE_INTEGER })).toEqual({
      entries: [],
      next: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each([-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])("refuses a cursor of %d", async (after) => {
    await expect(world.inbox(WORKERS, { after })).rejects.toThrow(/Inbox cursor out of range/);
  });
});

const THE_WORKER = { kind: "position", position: WORKER, generation: 1 } as const;

/** The worker fetches `id`, acks receipt of it, and then processing when `processed`. */
async function workedOn(id: string, through: "fetched" | "receipt" | "processed"): Promise<void> {
  const fetched = await world.fetch(
    { topology: BUILD, caller: THE_WORKER, delivery: delivery(id) },
    sendingAt(6_000, `fetch-${id}`),
  );
  if (!fetched.ok) throw new Error(`The fetch was refused: ${fetched.error.code}`);
  if (through === "fetched") return;
  const ack = { commandId: command(`receipt-${id}`), delivery: delivery(id), topology: BUILD, caller: THE_WORKER };
  const receipt = await world.ackReceipt(ack, sendingAt(7_000));
  if (!receipt.ok) throw new Error(`The receipt was refused: ${receipt.error.code}`);
  if (through === "receipt") return;
  const processed = await world.ackProcessing({ ...ack, commandId: command(`processing-${id}`) }, sendingAt(8_000));
  if (!processed.ok) throw new Error(`The processing ack was refused: ${processed.error.code}`);
}

describe("a mailbox's open mail", () => {
  it("is every delivery with no processing ack, in cursor order, whatever else it has", async () => {
    for (const id of ["a", "b", "c", "d"]) await sent(send({ commandId: command(id) }), id);
    await workedOn("b-2", "fetched");
    await workedOn("c-2", "receipt");
    await workedOn("d-2", "processed");

    expect((await world.inbox(WORKERS)).entries.map((entry) => [entry.delivery, entry.state])).toEqual([
      ["a-2", "created"],
      ["b-2", "handed_over"],
      ["c-2", "receipt_acked"],
      ["d-2", "done"],
    ]);
    const open = await world.open(WORKERS);
    expect(ids(open)).toEqual(["a-2", "b-2", "c-2"]);
    expect(open.next).toBe(await cursorOf("c-2"));
    expect(open.entries).toEqual((await world.inbox(WORKERS)).entries.slice(0, 3));
  });

  it("leaves out a delivery processed since the last read, and an empty page keeps the cursor", async () => {
    await sent(send({ commandId: command("a") }), "a");
    await sent(send({ commandId: command("b") }), "b");
    const first = await world.open(WORKERS, { limit: 1 });
    expect(ids(first)).toEqual(["a-2"]);

    await workedOn("b-2", "processed");

    expect(await world.open(WORKERS, { after: first.next })).toEqual({ entries: [], next: first.next });
    expect(ids(await world.open(WORKERS))).toEqual(["a-2"]);
  });

  it("is a mailbox's own: a person's and another position's are apart", async () => {
    await sent(leadInformsOwners("owners"), "o");
    await sent(send({ commandId: command("w") }), "w");

    expect(ids(await world.open(ADAS))).toEqual(["o-2"]);
    expect(ids(await world.open(WORKERS))).toEqual(["w-2"]);
    expect(await world.open(LEADS)).toEqual({ entries: [], next: 0 });
  });

  describe("with 101 deliveries open behind one processed", () => {
    beforeEach(async () => {
      await world.given(
        deliveryCreated("done", { kind: "position", position: WORKER }),
        ...processedEvents("done"),
        ...Array.from({ length: 101 }, (_, index) =>
          deliveryCreated(`d-${index + 1}`, { kind: "position", position: WORKER }),
        ),
      );
      await rebuildOnNextOpen();
    });

    it("holds at most 100, and the next page holds the 101st", async () => {
      const full = await world.open(WORKERS, { limit: 100 });
      expect(full.entries).toHaveLength(100);
      expect(full.entries[0]?.delivery).toBe("d-1");
      expect(full.entries.at(-1)?.delivery).toBe("d-100");

      expect(ids(await world.open(WORKERS, { after: full.next, limit: 100 }))).toEqual(["d-101"]);
    });

    it.each([101, 0])("refuses a limit of %d", async (limit) => {
      await expect(world.open(WORKERS, { limit })).rejects.toThrow(/Inbox limit out of range/);
    });

    it("refuses a cursor of -1", async () => {
      await expect(world.open(WORKERS, { after: -1 })).rejects.toThrow(/Inbox cursor out of range/);
    });
  });

  it.each([
    [
      "the open mail",
      (core: Core, tx: StorageTransaction) => core.readOpenDeliveries(tx, { mailbox: WORKERS, after: 0, limit: 100 }),
    ],
    [
      "the unread mail",
      (_core: Core, tx: StorageTransaction) => readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: 1 }),
    ],
  ] as const)("reads %s through the partial index of deliveries not yet processed", async (_what, read) => {
    expect(await world.query("SELECT sql FROM sqlite_schema WHERE name LIKE 'inbox_o%'", [])).toEqual([
      { sql: "CREATE INDEX inbox_open ON inbox (mailbox, sequence) WHERE state <> 'done'" },
    ]);
    const plan = await world.inTransaction(async (core, tx) => {
      // The statement the query runs, as it runs it, is the one whose plan is read.
      const ran: { sql: string; params: readonly SqlValue[] }[] = [];
      const watched: StorageTransaction = {
        exec: (sql, params) => tx.exec(sql, params),
        query: (sql, params) => {
          ran.push({ sql, params });
          return tx.query(sql, params);
        },
      };
      await read(core, watched);
      const [statement, ...rest] = ran;
      if (statement === undefined || rest.length > 0) throw new Error("Expected one statement");
      return tx.query(`EXPLAIN QUERY PLAN ${statement.sql}`, statement.params);
    });
    expect(plan.map((row) => row.detail)).toEqual([expect.stringContaining("USING INDEX inbox_open")]);
  });
});

describe("a session's own mail (#360)", () => {
  const FIRST = { kind: "session", position: WORKER, generation: 1 } as const;
  const SECOND = { kind: "session", position: WORKER, generation: 2 } as const;
  const POSITION = { kind: "position", position: WORKER } as const;
  const inTx = <T>(read: (tx: StorageTransaction) => Promise<T>) => world.inTransaction((_core, tx) => read(tx));

  /** Mail to the worker's position, to its first session and to its second, in that order of creation. */
  async function givenMail(...mail: readonly (readonly [string, DeliveryRecipient<"owner">])[]): Promise<void> {
    await world.given(...mail.map(([id, recipient]) => deliveryCreated(id, recipient)));
    await rebuildOnNextOpen();
  }

  it("is read by that session with its position's mail, by no other session, and not by a read for the position alone", async () => {
    await givenMail(["p1", POSITION], ["s1", FIRST], ["s2", SECOND], ["p2", POSITION]);

    for (const read of [world.inbox, world.open]) {
      expect(ids(await read(WORKERS_FIRST))).toEqual(["p1", "s1", "p2"]);
      expect(ids(await read(WORKERS_SECOND))).toEqual(["p1", "s2", "p2"]);
      expect(ids(await read(WORKERS))).toEqual(["p1", "p2"]);
    }
    expect((await world.inbox(WORKERS_FIRST)).entries[1]?.recipient).toEqual(FIRST);
  });

  it("pages over what the session reads, passing over another session's mail between and after", async () => {
    await givenMail(
      ["s2a", SECOND],
      ["p1", POSITION],
      ["s2b", SECOND],
      ["s1", FIRST],
      ["s2c", SECOND],
      ["p2", POSITION],
      ["s2d", SECOND],
    );

    const first = await world.open(WORKERS_FIRST, { limit: 2 });
    expect(ids(first)).toEqual(["p1", "s1"]);
    expect(first.next).toBe(await cursorOf("s1"));
    const second = await world.open(WORKERS_FIRST, { after: first.next, limit: 2 });
    expect(ids(second)).toEqual(["p2"]);
    expect(second.next).toBe(await cursorOf("p2"));
    expect(await world.open(WORKERS_FIRST, { after: second.next, limit: 2 })).toEqual({
      entries: [],
      next: second.next,
    });
  });

  it("moves the last cursor and the count of open mail of that session alone", async () => {
    await givenMail(["p1", POSITION], ["s1", FIRST], ["s2", SECOND]);

    const read = (mailbox: Mailbox) =>
      inTx(async (tx) => [await lastCursor(tx, mailbox), await countOpenDeliveries(tx, mailbox)]);
    expect(await read(WORKERS)).toEqual([await cursorOf("p1"), 1]);
    expect(await read(WORKERS_FIRST)).toEqual([await cursorOf("s1"), 2]);
    expect(await read(WORKERS_SECOND)).toEqual([await cursorOf("s2"), 2]);
  });

  it("counts as the unread mail of that session alone, and of no read without a session", async () => {
    await givenMail(["s1", FIRST], ["s2", SECOND], ["s2b", SECOND]);

    expect(await inTx((tx) => readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: 1 }))).toMatchObject({
      count: 1,
    });
    expect(await inTx((tx) => readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: 2 }))).toMatchObject({
      count: 2,
    });
    expect(await inTx((tx) => readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: undefined }))).toEqual({
      kind: "none",
    });
  });

  it("is listed among that session's unacked notices with its position's mail, and not among another session's", async () => {
    await givenMail(["p1", POSITION], ["s1", FIRST], ["s2", SECOND], ["p2", POSITION]);

    const read = (generation: number) =>
      inTx((tx) =>
        readUnacked(tx, {
          now: GIVEN_AT,
          position: WORKER,
          generation,
          after: 0,
          through: Number.MAX_SAFE_INTEGER,
          limit: 100,
        }),
      );
    expect(ids(await read(1))).toEqual(["p1", "s1", "p2"]);
    expect(ids(await read(2))).toEqual(["p1", "s2", "p2"]);
  });

  it("goes back when the position ends, whichever session it is for, beside the position's own (#360, part 4)", async () => {
    await givenMail(["s1", FIRST], ["p1", POSITION], ["s2", SECOND]);
    const ended = { kind: "position_ended", position: WORKER } as const;

    expect(ids(await inTx((tx) => readGoingBack(tx, { from: ended, after: 0, limit: 100 })))).toEqual([
      "s1",
      "p1",
      "s2",
    ]);
    expect(await inTx((tx) => countGoingBack(tx, ended))).toBe(3);
  });

  it.each([
    [1, []],
    [2, ["s1"]],
    [3, ["s1", "s2"]],
  ] as const)(
    "goes back for sessions before generation %i only when sent to one of them, never the position's",
    async (generation, expected) => {
      await givenMail(["s1", FIRST], ["p1", POSITION], ["s2", SECOND]);
      const before = { kind: "sessions_before", position: WORKER, generation } as const;

      expect(ids(await inTx((tx) => readGoingBack(tx, { from: before, after: 0, limit: 100 })))).toEqual(expected);
      expect(await inTx((tx) => countGoingBack(tx, before))).toBe(expected.length);
    },
  );

  // A session acks receipt of its own mail and is done with it only by a
  // processing ack, so a receipt keeps its mail going back, as a position's
  // receipt does not (#360, part 4).
  it("goes back once receipt is acked, and not once the session is done with it", async () => {
    await givenMail(["s1", FIRST], ["s1r", FIRST], ["s1d", FIRST]);
    await world.inbox(WORKERS);
    await world.exec("UPDATE inbox SET state = ? WHERE delivery_id = ?", ["receipt_acked", "s1r"]);
    await world.exec("UPDATE inbox SET state = ? WHERE delivery_id = ?", ["done", "s1d"]);
    const before = { kind: "sessions_before", position: WORKER, generation: 2 } as const;

    expect(ids(await inTx((tx) => readGoingBack(tx, { from: before, after: 0, limit: 100 })))).toEqual(["s1", "s1r"]);
    expect(await inTx((tx) => countGoingBack(tx, before))).toBe(2);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses to read sessions before generation %s", async (generation) => {
    const before = { kind: "sessions_before", position: WORKER, generation } as const;

    await expect(inTx((tx) => countGoingBack(tx, before))).rejects.toThrow(RangeError);
    await expect(inTx((tx) => readGoingBack(tx, { from: before, after: 0, limit: 100 }))).rejects.toThrow(RangeError);
  });

  it("is among the directives a plan reads for the position, whichever session it is for", async () => {
    await givenMail(["s1", FIRST], ["p1", POSITION], ["s2", SECOND]);

    expect((await inTx((tx) => readOpenDirectives(tx, WORKER))).map((each) => each.delivery)).toEqual([
      "s1",
      "p1",
      "s2",
    ]);
  });

  it("is read through the partial index of deliveries not yet processed", async () => {
    await givenMail(["s1", FIRST]);
    const plan = await world.inTransaction(async (core, tx) => {
      const ran: { sql: string; params: readonly SqlValue[] }[] = [];
      const watched: StorageTransaction = {
        exec: (sql, params) => tx.exec(sql, params),
        query: (sql, params) => {
          ran.push({ sql, params });
          return tx.query(sql, params);
        },
      };
      await core.readOpenDeliveries(watched, { mailbox: WORKERS_FIRST, after: 0, limit: 100 });
      const [statement, ...rest] = ran;
      if (statement === undefined || rest.length > 0) throw new Error("Expected one statement");
      return tx.query(`EXPLAIN QUERY PLAN ${statement.sql}`, statement.params);
    });
    expect(plan.map((row) => row.detail)).toEqual([expect.stringContaining("USING INDEX inbox_open")]);
  });

  // Each row is read by a mailbox whose read reaches it, the generation it was given included.
  it.each([
    ["another session's generation on a session's row", "s1", 2, WORKERS_SECOND],
    ["a generation on a position's row", "p1", 1, WORKERS_FIRST],
    ["no generation on a session's row", "s1", null, WORKERS],
  ] as const)("refuses a row with %s", async (_what, delivery, generation, reader) => {
    await givenMail(["p1", POSITION], ["s1", FIRST]);
    await world.inbox(WORKERS);
    await world.exec("UPDATE inbox SET recipient_generation = ? WHERE delivery_id = ?", [generation, delivery]);

    await expect(world.inbox(reader)).rejects.toThrow(/names another session than its recipient's/);
  });
});

describe("a mailbox's mail that goes back when its position ends", () => {
  const endOf = (mailbox: Extract<Mailbox, { readonly kind: "position" }>) =>
    ({ kind: "position_ended", position: mailbox.position }) as const;
  const goingBack = (
    mailbox: Extract<Mailbox, { readonly kind: "position" }>,
    page: { after?: number; limit?: number } = {},
  ) =>
    world.inTransaction((_core, tx) =>
      readGoingBack(tx, { from: endOf(mailbox), after: page.after ?? 0, limit: page.limit ?? 100 }),
    );
  const counted = (mailbox: Extract<Mailbox, { readonly kind: "position" }>) =>
    world.inTransaction((_core, tx) => countGoingBack(tx, endOf(mailbox)));

  it("is the mail no session collected, handed over or not, and the count is what the read gives (#360)", async () => {
    for (const id of ["a", "b", "c", "d"]) await sent(send({ commandId: command(id) }), id);
    await workedOn("b-2", "fetched");
    await workedOn("c-2", "receipt");
    await workedOn("d-2", "processed");

    const page = await goingBack(WORKERS);
    expect(page.entries.map((entry) => [entry.delivery, entry.state])).toEqual([
      ["a-2", "created"],
      ["b-2", "handed_over"],
    ]);
    expect(page.next).toBe(await cursorOf("b-2"));
    expect(await counted(WORKERS)).toBe(2);
  });

  it("holds only its own mailbox's mail, none of a person's or another position's", async () => {
    await sent(leadInformsOwners("owners"), "o");
    await sent(send({ commandId: command("w") }), "w");

    expect(ids(await goingBack(WORKERS))).toEqual(["w-2"]);
    expect(await counted(WORKERS)).toBe(1);
    expect(await goingBack(LEADS)).toEqual({ entries: [], next: 0 });
    expect(await counted(LEADS)).toBe(0);
  });

  // A later server rolled back from may have written a state this one does
  // not know: passed over, a return would end as if nothing were left and
  // take its mark away, and that mail would never go back (#360).
  it("refuses a row in a state this code does not know, and counts it as still to go back", async () => {
    await sent(send({ commandId: command("a") }), "a");
    await world.exec("UPDATE inbox SET state = 'a_later_state'", []);

    await expect(goingBack(WORKERS)).rejects.toThrow("An inbox row does not parse");
    expect(await counted(WORKERS)).toBe(1);
  });

  it("pages over what goes back, passing over mail collected between", async () => {
    for (const id of ["a", "b", "c"]) await sent(send({ commandId: command(id) }), id);
    await workedOn("b-2", "receipt");

    const first = await goingBack(WORKERS, { limit: 1 });
    expect(ids(first)).toEqual(["a-2"]);
    expect(ids(await goingBack(WORKERS, { after: first.next, limit: 1 }))).toEqual(["c-2"]);
  });

  it.each([
    ["the read", (tx: StorageTransaction) => readGoingBack(tx, { from: WORKER_ENDED, after: 0, limit: 100 })],
    ["the count", (tx: StorageTransaction) => countGoingBack(tx, WORKER_ENDED)],
  ] as const)("serves %s through the partial index of deliveries not yet processed", async (_what, read) => {
    const plan = await world.inTransaction(async (_core, tx) => {
      const ran: { sql: string; params: readonly SqlValue[] }[] = [];
      const watched: StorageTransaction = {
        exec: (sql, params) => tx.exec(sql, params),
        query: (sql, params) => {
          ran.push({ sql, params });
          return tx.query(sql, params);
        },
      };
      await read(watched);
      const [statement, ...rest] = ran;
      if (statement === undefined || rest.length > 0) throw new Error("Expected one statement");
      return tx.query(`EXPLAIN QUERY PLAN ${statement.sql}`, statement.params);
    });
    expect(plan.map((row) => row.detail)).toEqual([expect.stringContaining("USING INDEX inbox_open")]);
  });
});

describe("a sender's list", () => {
  const LEADS_FIRST = { position: LEAD, generation: 1 } as const;
  const readLeads = (read: { readonly before?: number; readonly limit: number }) =>
    world.inTransaction((_core, tx) =>
      readSent(tx, { by: LEADS_FIRST, before: read.before, limit: read.limit, filter: "all" }),
    );

  beforeEach(async () => {
    await sent(send({ commandId: command("a") }), "a");
    await sent(send({ commandId: command("b") }), "b");
  });

  it.each([1, 20])("reads with a limit of %d", async (limit) => {
    const page = await readLeads({ limit });
    expect(page.entries.map((entry) => entry.delivery)).toEqual(["b-2", "a-2"].slice(0, limit));
    expect(page.more).toBe(limit === 1);
  });

  it.each([0, 21])("refuses a limit of %d", async (limit) => {
    await expect(readLeads({ limit })).rejects.toThrow(/Sent limit out of range/);
  });

  it("reads before a cursor of 1, which nothing comes before", async () => {
    expect(await readLeads({ before: 1, limit: 20 })).toEqual({ entries: [], more: false });
  });

  it("refuses a cursor of 0", async () => {
    await expect(readLeads({ before: 0, limit: 20 })).rejects.toThrow(/Sent cursor out of range/);
  });

  // Read through the recipient's mailbox, since a sender's own read finds a
  // row by these columns and would pass over one they no longer match.
  it.each([
    ["mailbox", "UPDATE inbox SET sender_mailbox = ?", [JSON.stringify(["position", WORKER])]],
    ["generation", "UPDATE inbox SET sender_generation = 2", []],
  ] as const)("throws on a row whose sender's %s is not its sender's", async (_what, sql, params) => {
    await world.exec(sql, params);

    await expect(world.inbox(WORKERS)).rejects.toThrow("names another sender than its own");
  });

  it("throws on a returned row with no return", async () => {
    await world.exec("UPDATE inbox SET state = 'returned'", []);

    await expect(readLeads({ limit: 20 })).rejects.toThrow("has no return row");
  });

  it("throws on a row with a return that is not returned", async () => {
    await world.exec(
      `INSERT INTO inbox_returns (delivery_id, mailbox, message_id, recipient, sender, kind, reason, returned_at)
       SELECT delivery_id, mailbox, message_id, recipient, sender, kind, 'hand_over', 6000 FROM inbox WHERE delivery_id = 'a-2'`,
      [],
    );

    await expect(readLeads({ limit: 20 })).rejects.toThrow("has a return and is created");
  });

  it.each(["all", "receipt_not_acked"] as const)(
    "reads the %s filter through the partial index of senders",
    async (filter) => {
      expect(await world.query("SELECT sql FROM sqlite_schema WHERE name = 'inbox_by_sender'", [])).toEqual([
        {
          sql: "CREATE INDEX inbox_by_sender ON inbox (sender_mailbox, sender_generation, sequence) WHERE sender_generation IS NOT NULL",
        },
      ]);
      const plan = await world.inTransaction(async (_core, tx) => {
        // The statement the read runs, as it runs it, is the one whose plan is read.
        const ran: { sql: string; params: readonly SqlValue[] }[] = [];
        const watched: StorageTransaction = {
          exec: (sql, params) => tx.exec(sql, params),
          query: (sql, params) => {
            ran.push({ sql, params });
            return tx.query(sql, params);
          },
        };
        await readSent(watched, { by: LEADS_FIRST, before: undefined, limit: 20, filter });
        const [statement, ...rest] = ran;
        if (statement === undefined || rest.length > 0) throw new Error("Expected one statement");
        return tx.query(`EXPLAIN QUERY PLAN ${statement.sql}`, statement.params);
      });
      // The whole plan: a sort of the session's rows outside the index would add a step.
      expect(plan.map((row) => row.detail)).toEqual([
        // The cursor bounds the search on the index, so a later page reads no row a page before it gave.
        expect.stringContaining(
          "SEARCH inbox USING INDEX inbox_by_sender (sender_mailbox=? AND sender_generation=? AND sequence<?)",
        ),
        expect.stringMatching(/^SEARCH inbox_returns USING .*\(delivery_id=\?\)/),
      ]);
    },
  );
});

/** What undoes schema step 15, for a test that stages a workspace from before it. */
const UNDO_INBOX_OPEN = [
  "DROP INDEX inbox_open",
  "CREATE INDEX inbox_outstanding ON inbox (mailbox, sequence) WHERE state <> 'processing_acked'",
] as const;

/** A handover, a receipt and a processing ack of `id` by the worker's first session. */
function processedEvents(id: string): readonly DeliveryEvent[] {
  const envelope = (step: string) => ({
    stream: { kind: "delivery", id },
    occurredAt: made(instant(6_000)),
    commandId: command(`${step}-${id}`),
  });
  const worker = { kind: "position", id: WORKER } as const;
  return [
    {
      ...envelope("fetch"),
      type: "DeliveryHandedOver",
      v: 1,
      assertedBy: { kind: "control_plane" },
      payload: { route: "fetch", generation: 1 },
    },
    { ...envelope("receipt"), type: "ReceiptAcked", v: 1, assertedBy: worker, payload: { generation: 1 } },
    {
      ...envelope("processing"),
      type: "ProcessingAcked",
      v: 2,
      assertedBy: worker,
      payload: { generation: 1 },
    },
  ];
}

/** The events of `id` handed over to and receipt acked by the worker's session of `generation`. */
function receiptBy(id: string, generation: number): readonly DeliveryEvent[] {
  const envelope = (step: string) => ({
    stream: { kind: "delivery", id },
    occurredAt: made(instant(6_000)),
    commandId: command(`${step}-${id}`),
  });
  return [
    {
      ...envelope("fetch"),
      type: "DeliveryHandedOver",
      v: 1,
      assertedBy: { kind: "control_plane" },
      payload: { route: "fetch", generation },
    },
    {
      ...envelope("receipt"),
      type: "ReceiptAcked",
      v: 1,
      assertedBy: { kind: "position", id: WORKER },
      payload: { generation },
    },
  ];
}

describe("a returned delivery", () => {
  /** The return of `id`, which the worker's session was handed, with the reason `reason`, at 9 000. */
  async function returnOf(id: string): Promise<DeliveryEvent> {
    const { state } = (await world.loadDelivery(made(deliveryId(id)))).model;
    if (state.status !== "handed_over" || state.recipient.kind !== "position") {
      throw new Error(`Expected a position's delivery handed over, got one that is ${state.status}`);
    }
    const { sender, message, kind } = state;
    const recipient = { kind: "position", position: state.recipient.position, reason: "hand_over" } as const;
    return {
      type: "DeliveryReturned",
      v: 3,
      stream: { kind: "delivery", id },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(9_000)),
      commandId: command(`return-${id}`),
      payload: { sender, recipient, message, kind },
    };
  }
  const returns = (mailbox: Mailbox) =>
    world.inTransaction((_core, tx) => readReturns(tx, { mailbox, after: 0, limit: 100 }));
  const openMail = (mailbox: Mailbox) =>
    world.inTransaction((core, tx) => core.readOpenDeliveries(tx, { mailbox, after: 0, limit: 100 }));

  it("reads a group return as one session's alongside version 3, before and after a rebuild", async () => {
    for (const id of ["a", "b"]) {
      await sent(send({ commandId: command(id) }), id);
      await workedOn(`${id}-2`, "fetched");
    }
    const group = await returnOf("b-2");
    if (group.type !== "DeliveryReturned") throw new Error("Expected a return");
    const recipient = {
      kind: "group_position",
      position: WORKER,
      generation: 1,
      taken: true,
      reason: "replaced",
    } as const;
    await workedOn("b-2", "receipt");
    await world.given(await returnOf("a-2"), { ...group, v: 4, payload: { ...group.payload, recipient } });
    const events = (await world.log()).slice(-2);
    await world.inTransaction((core, tx) => core.projectEvents(tx, { projectors: core.PROJECTORS, events }));
    const by = { position: LEAD, generation: 1 };
    for (const rebuild of [false, true]) {
      if (rebuild) await rebuildOnNextOpen();
      const page = await world.inTransaction((_core, tx) =>
        readSent(tx, { by, before: undefined, limit: 20, filter: "all" }),
      );
      expect(page.entries).toMatchObject([
        {
          delivery: "b-2",
          recipient: { kind: "session", position: WORKER, generation: 1 },
          state: "returned",
          reason: "replaced",
        },
        { delivery: "a-2", recipient: { kind: "position", position: WORKER }, state: "returned", reason: "hand_over" },
      ]);
      const fetched = await world.unopened((core, host) =>
        core.fetchReturn(host, {
          request: { topology: BUILD, caller: { kind: "position", ...by }, delivery: delivery("b-2") },
          sessions: "given",
        }),
      );
      expect(fetched).toMatchObject({
        ok: true,
        value: { reason: "replaced", session: { generation: 1, taken: true } },
      });
    }
  });

  it("leaves its recipient's mailbox, and is listed among its sender's returns, before a rebuild and after", async () => {
    const [returned] = await sent(send({ commandId: command("a") }), "a");
    const [kept] = await sent(send({ commandId: command("b") }), "b", 6_000);
    if (returned === undefined || kept === undefined) throw new Error("A send made no delivery");
    await workedOn(returned, "fetched");
    await world.given(await returnOf(returned));
    await rebuildOnNextOpen();

    const workers = await world.inbox(WORKERS);
    expect(ids(workers)).toEqual([kept]);
    expect(ids(await openMail(WORKERS))).toEqual([kept]);
    expect(
      ids(await world.inTransaction((_core, tx) => readGoingBack(tx, { from: WORKER_ENDED, after: 0, limit: 100 }))),
    ).toEqual([kept]);
    expect(await world.inTransaction((_core, tx) => countGoingBack(tx, WORKER_ENDED))).toBe(1);
    const directives = await world.inTransaction((_core, tx) => readOpenDirectives(tx, WORKER));
    expect(directives.map((directive) => directive.delivery)).toEqual([kept]);
    expect(
      await world.inTransaction((_core, tx) => readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: 1 })),
    ).toEqual({
      kind: "waiting",
      count: 1,
      oldestAt: made(instant(6_000)),
    });
    const leads = await returns(LEADS);
    expect(leads).toEqual({
      entries: [
        {
          cursor: (await world.log()).length,
          delivery: delivery(returned),
          message: expect.any(String),
          recipient: WORKER,
          sender: { kind: "position", position: LEAD, generation: 1 },
          kind: "direct",
          reason: "hand_over",
          returnedAt: made(instant(9_000)),
        },
      ],
      next: (await world.log()).length,
    });
    expect(await returns(WORKERS)).toEqual({ entries: [], next: 0 });

    await world.inTransaction((core, tx) =>
      core.rebuildProjector(tx, { projector: core.inboxProjector, at: made(instant(9_500)) }),
    );
    expect(await world.inbox(WORKERS)).toEqual(workers);
    expect(await returns(LEADS)).toEqual(leads);
  });

  it("is listed in a person's returns when a person sent it", async () => {
    const [id] = await sent(adaDirectsWorker("a"), "a");
    if (id === undefined) throw new Error("The send made no delivery");
    await workedOn(id, "fetched");
    await world.given(await returnOf(id));
    await rebuildOnNextOpen();

    expect((await returns(ADAS)).entries.map((entry) => [entry.delivery, entry.sender])).toEqual([
      [delivery(id), { kind: "person", person: "ada" }],
    ]);
    expect(await returns(LEADS)).toEqual({ entries: [], next: 0 });
  });

  it("pages after the cursor given", async () => {
    const delivered: string[] = [];
    for (const id of ["a", "b", "c"]) {
      const [each] = await sent(send({ commandId: command(id) }), id);
      if (each === undefined) throw new Error("A send made no delivery");
      await workedOn(each, "fetched");
      delivered.push(each);
    }
    for (const id of delivered) await world.given(await returnOf(id));
    await rebuildOnNextOpen();

    const first = await world.inTransaction((_core, tx) => readReturns(tx, { mailbox: LEADS, after: 0, limit: 2 }));
    expect(first.entries.map((entry) => entry.delivery)).toEqual(delivered.slice(0, 2));
    const second = await world.inTransaction((_core, tx) =>
      readReturns(tx, { mailbox: LEADS, after: first.next, limit: 2 }),
    );
    expect(second.entries.map((entry) => entry.delivery)).toEqual(delivered.slice(2));
    expect(second.next).toBe(second.entries.at(-1)?.cursor);
  });
});

describe("a position's unread mail", () => {
  it("is counted from the oldest delivery unread, not the newest, and an acked receipt passes to the next", async () => {
    const [oldest] = await sent(send({ commandId: command("unread-1") }), "unread-1", 5_000);
    await sent(send({ commandId: command("unread-2") }), "unread-2", 6_000);
    await sent(send({ commandId: command("unread-3") }), "unread-3", 7_000);
    const unread = (): Promise<Unread> =>
      world.inTransaction((_core, tx) => readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: 1 }));

    expect(await unread()).toEqual({ kind: "waiting", count: 3, oldestAt: made(instant(5_000)) });

    await workedOn(oldest ?? fail(), "receipt");
    expect(await unread()).toEqual({ kind: "waiting", count: 2, oldestAt: made(instant(6_000)) });
  });
});

describe("a session's unacked notices (#523)", () => {
  const unacked = (read: Partial<UnackedRead> = {}): Promise<InboxPage> =>
    world.inTransaction((_core, tx) =>
      readUnacked(tx, {
        now: GIVEN_AT,
        position: WORKER,
        generation: 1,
        after: 0,
        through: Number.MAX_SAFE_INTEGER,
        limit: 100,
        ...read,
      }),
    );

  it("lists the deliveries created or handed over, oldest first, and none acked by the session or done", async () => {
    const delivered: string[] = [];
    for (const id of ["a", "b", "c", "d"]) {
      const [each] = await sent(send({ commandId: command(id) }), id, 5_000 + delivered.length);
      delivered.push(each ?? fail());
    }
    const [untouched, fetched, acked, done] = delivered;
    await workedOn(fetched ?? fail(), "fetched");
    await workedOn(acked ?? fail(), "receipt");
    await workedOn(done ?? fail(), "processed");

    const page = await unacked();
    expect(ids(page)).toEqual([untouched, fetched]);
    expect(page.entries.map((entry) => entry.state)).toEqual(["created", "handed_over"]);
    expect(page.next).toBe(await cursorOf(fetched ?? fail()));
  });

  it("lists a receipt an earlier session acked as not acked by the session bound now", async () => {
    const [acked] = await sent(send({ commandId: command("a") }), "a");
    await workedOn(acked ?? fail(), "receipt");

    expect(ids(await unacked({ generation: 1 }))).toEqual([]);
    expect(ids(await unacked({ generation: 2 }))).toEqual([acked]);
  });

  it("lists the cursors after `after` and through `through`, each bound its own", async () => {
    const delivered: string[] = [];
    for (const id of ["a", "b", "c"]) {
      const [each] = await sent(send({ commandId: command(id) }), id);
      delivered.push(each ?? fail());
    }
    const cursors: number[] = [];
    for (const id of delivered) cursors.push(await cursorOf(id));
    const [first, second, third] = cursors;

    expect(ids(await unacked({ after: first ?? fail(), through: third ?? fail() }))).toEqual(delivered.slice(1));
    expect(ids(await unacked({ after: (first ?? fail()) - 1, through: second ?? fail() }))).toEqual(
      delivered.slice(0, 2),
    );
    expect(ids(await unacked({ through: (second ?? fail()) - 1 }))).toEqual(delivered.slice(0, 1));
    expect(await unacked({ after: second ?? fail(), through: second ?? fail() })).toEqual({
      entries: [],
      next: second,
    });
  });

  it("pages at the limit, with the next page after the last listed", async () => {
    for (const id of ["a", "b", "c"]) await sent(send({ commandId: command(id) }), id);

    const first = await unacked({ limit: 2 });
    expect(first.entries).toHaveLength(2);
    const second = await unacked({ after: first.next, limit: 2 });
    expect(second.entries).toHaveLength(1);
    expect([...ids(first), ...ids(second)]).toEqual(ids(await unacked()));
  });

  it("refuses a `through` before `after` or past a safe integer, and a page out of range", async () => {
    await expect(unacked({ after: 5, through: 4 })).rejects.toThrow(RangeError);
    await expect(unacked({ through: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow(RangeError);
    await expect(unacked({ through: 1.5 })).rejects.toThrow(RangeError);
    await expect(unacked({ limit: 101 })).rejects.toThrow(RangeError);
    expect(await unacked({ after: 5, through: 5 })).toEqual({ entries: [], next: 5 });
  });
});

describe("a page of a session's unacked notices (#523)", () => {
  it("reads each part through its own partial index, never the index of all open mail", async () => {
    // Receipts of generations 1 and 3 not done, read as generation 2: a part for each.
    await world.given(
      ...[1, 3].flatMap((generation) => [
        deliveryCreated(`g-${generation}`, { kind: "position", position: WORKER }),
        ...receiptBy(`g-${generation}`, generation),
      ]),
      deliveryCreated("open", { kind: "position", position: WORKER }),
    );
    await rebuildOnNextOpen();
    await world.open(WORKERS);
    const plans = await world.inTransaction(async (_core, tx) => {
      const ran: { sql: string; params: readonly SqlValue[] }[] = [];
      const watched: StorageTransaction = {
        exec: (sql, params) => tx.exec(sql, params),
        query: (sql, params) => {
          ran.push({ sql, params });
          return tx.query(sql, params);
        },
      };
      const page = await readUnacked(watched, {
        now: GIVEN_AT,
        position: WORKER,
        generation: 2,
        after: 0,
        through: Number.MAX_SAFE_INTEGER,
        limit: 100,
      });
      expect(ids(page)).toEqual(["g-1", "g-3", "open"]);
      const explained: string[][] = [];
      for (const { sql, params } of ran) {
        const plan = await tx.query(`EXPLAIN QUERY PLAN ${sql}`, params);
        explained.push(plan.map((row) => String(row.detail)).filter((detail) => /^(SEARCH|SCAN)/.test(detail)));
      }
      return explained;
    });
    const part = (index: string, seek: string) => [
      expect.stringMatching(
        new RegExp(`^SEARCH inbox USING INDEX ${index} \\(mailbox=\\?${seek} AND sequence>\\? AND sequence<\\?\\)$`),
      ),
    ];
    expect(plans).toEqual([
      // The generations with receipts not done, one seek each.
      [
        expect.stringMatching(
          /^SEARCH inbox USING COVERING INDEX inbox_receipted \(mailbox=\? AND receipt_generation>\?\)$/,
        ),
        expect.stringMatching(/^SCAN generations$/),
        expect.stringMatching(
          /^SEARCH inbox USING COVERING INDEX inbox_receipted \(mailbox=\? AND receipt_generation>\?\)$/,
        ),
        expect.stringMatching(/^SCAN generations$/),
      ],
      part("inbox_unreceipted", ""),
      part("inbox_receipted", " AND receipt_generation=\\?"),
      part("inbox_receipted", " AND receipt_generation=\\?"),
    ]);
  });

  // 1,501 events given and rebuilt, which a slow runner may take past five seconds to do.
  it("lists the one notice not acked behind a long run its session acked receipt of and is not done with", {
    timeout: 60_000,
  }, async () => {
    // The run is given, not sent, so no limit on sending stands in its way.
    await world.given(
      ...Array.from({ length: 500 }, (_, index) => [
        deliveryCreated(`r-${index}`, { kind: "position", position: WORKER }),
        ...receiptBy(`r-${index}`, 1),
      ]).flat(),
      deliveryCreated("last", { kind: "position", position: WORKER }),
    );
    await rebuildOnNextOpen();
    const last = "last";

    const page = await world.inTransaction((_core, tx) =>
      readUnacked(tx, {
        now: GIVEN_AT,
        position: WORKER,
        generation: 1,
        after: 0,
        through: Number.MAX_SAFE_INTEGER,
        limit: 1,
      }),
    );
    expect(ids(page)).toEqual([last]);
  });
});

describe("a position's mailbox and a person's", () => {
  it("each list only their own deliveries, though the person's id is the position's", async () => {
    await world.given(ownerBound(WORKER));
    const toOwners = await sent(leadInformsOwners("owners"), "o");
    const [toWorker] = await sent(send({ commandId: command("w") }), "w");
    expect(toOwners).toHaveLength(2);

    const workerAsPerson = await world.inbox({ kind: "person", person: WORKER });
    expect(workerAsPerson.entries).toEqual([
      expect.objectContaining({ recipient: { kind: "person", person: WORKER, role: "owner" }, kind: "inform" }),
    ]);
    expect(ids(await world.inbox(WORKERS))).toEqual([toWorker]);
    expect((await world.inbox(ADAS)).entries).toEqual([
      expect.objectContaining({ recipient: { kind: "person", person: "ada", role: "owner" } }),
    ]);
    expect(new Set([...ids(workerAsPerson), ...ids(await world.inbox(ADAS))])).toEqual(new Set(toOwners));
  });
});

/**
 * The mailboxes the property's deliveries go to: a position and a person
 * share the id `position-1`, and the worker's mailbox also holds mail for its
 * sessions of generation 1 and 2 alone, which each of those reads with the
 * position's (#360).
 */
const RECIPIENTS: readonly DeliveryRecipient<"owner">[] = [
  { kind: "position", position: LEAD },
  { kind: "position", position: WORKER },
  { kind: "person", person: LEAD, role: "owner" },
  { kind: "person", person: "ada", role: "owner" },
  { kind: "session", position: WORKER, generation: 1 },
  { kind: "session", position: WORKER, generation: 2 },
];
const WORKERS_FIRST: Mailbox = { kind: "position", position: WORKER, session: 1 };
const WORKERS_SECOND: Mailbox = { kind: "position", position: WORKER, session: 2 };
const MAILBOXES: readonly Mailbox[] = [
  LEADS,
  WORKERS,
  { kind: "person", person: LEAD },
  ADAS,
  WORKERS_FIRST,
  WORKERS_SECOND,
];

/**
 * How far one delivery went: up to two handovers, then a receipt when it was
 * handed over, from the session of generation 1 or 2, and when it was 1, a
 * later session's receipt after it, then a processing ack when it was acked,
 * then one more handover when it was handed over at all, which a later
 * receive or fetch made before #417 and now makes only for a later session,
 * drawn to the last session that acked receipt where one did, since a
 * replaced session is refused one. Handovers that only logs from before #417
 * hold, such as a second to the same session or one after a processing ack,
 * are drawn too, since those logs are kept. A position's delivery no receipt
 * was acked for may instead be returned, which ends it. Each later step
 * only where the one before it came, as the delivery decides.
 */
const lifecycle = fc
  .tuple(
    fc.nat(2),
    fc.boolean(),
    fc.integer({ min: 1, max: 2 }),
    fc.boolean(),
    fc.boolean(),
    fc.boolean(),
    fc.boolean(),
  )
  .map(([handovers, receipt, receiptGeneration, replaced, processing, again, returned]) => {
    const acked = handovers > 0 && receipt;
    const returnedNow = !acked && returned;
    return {
      handovers,
      receipt: acked,
      receiptGeneration,
      replaced: acked && receiptGeneration === 1 && replaced,
      processing: acked && processing,
      again: handovers > 0 && again && !returnedNow,
      returned: returnedNow,
    };
  });

/**
 * Deliveries with distinct ids, each to one of the recipients, at increasing
 * sequence numbers with gaps, and each delivery's later events, as its
 * lifecycle draws them, later in the log than every creation.
 */
const deliveries = fc
  .uniqueArray(
    fc.tuple(
      fc.stringMatching(/^[a-z0-9]{1,6}$/),
      fc.nat(RECIPIENTS.length - 1),
      fc.integer({ min: 1, max: 3 }),
      lifecycle,
    ),
    {
      minLength: 1,
      maxLength: 15,
      selector: ([id]) => id,
    },
  )
  .map((drawn) => {
    let sequence = 0;
    const created = drawn.map(([id, recipient, gap]): StoredEvent => {
      sequence += gap;
      const event = deliveryCreated(id, RECIPIENTS[recipient] ?? RECIPIENTS[0] ?? fail());
      return { ...event, streamVersion: 1, sequence, recordedAt: event.occurredAt };
    });
    const later = drawn.flatMap(([id, recipient, , steps]) =>
      laterEvents(id, RECIPIENTS[recipient] ?? fail(), steps).map((event, index): StoredEvent => {
        sequence += 1;
        return { ...event, streamVersion: index + 2, sequence, recordedAt: event.occurredAt };
      }),
    );
    return [...created, ...later];
  });

/**
 * The events after `id`'s creation that its lifecycle drew, as `recipient`
 * would record them. Mail for one session is acked by that session alone, and
 * is never returned, which part 4 of #360 brings.
 */
function laterEvents(
  id: string,
  recipient: DeliveryRecipient,
  steps: {
    readonly handovers: number;
    readonly receipt: boolean;
    readonly receiptGeneration: number;
    readonly replaced: boolean;
    readonly processing: boolean;
    readonly again: boolean;
    readonly returned: boolean;
  },
): readonly DeliveryEvent[] {
  const { kind } = recipient;
  const position = kind !== "person";
  const forSession = kind === "session" ? recipient.generation : undefined;
  const session = position ? { generation: forSession ?? 1 } : {};
  // A person's receipt records no generation, and a person's session is never replaced.
  const receiptSession = position ? { generation: forSession ?? steps.receiptGeneration } : {};
  const replaced = kind === "position" && steps.replaced;
  const lastSession = replaced ? { generation: 2 } : receiptSession;
  const asserter = position ? ({ kind: "position", id: LEAD } as const) : ({ kind: "person", id: "ada" } as const);
  const envelope = (step: string) => ({
    stream: { kind: "delivery", id },
    occurredAt: made(instant(6_000)),
    commandId: command(`${step}-${id}`),
  });
  const handover = (index: number, to: { readonly generation?: number }): DeliveryEvent => ({
    ...envelope(`receive-${index}`),
    type: "DeliveryHandedOver",
    v: 1,
    assertedBy: { kind: "control_plane" },
    payload: { route: "receive", ...to },
  });
  return [
    ...Array.from({ length: steps.handovers }, (_, index) => handover(index, session)),
    ...(steps.receipt
      ? [{ ...envelope("receipt"), type: "ReceiptAcked", v: 1, assertedBy: asserter, payload: receiptSession } as const]
      : []),
    ...(replaced
      ? [
          {
            ...envelope("receipt-again"),
            type: "ReceiptAcked",
            v: 1,
            assertedBy: asserter,
            payload: lastSession,
          } as const,
        ]
      : []),
    ...(steps.processing
      ? [
          {
            ...envelope("processing"),
            type: "ProcessingAcked",
            v: 2,
            assertedBy: asserter,
            payload: lastSession,
          } as const,
        ]
      : []),
    // The later handover goes to the last session that acked receipt, when one did: an earlier session is replaced
    // by then and refused its handover, so no log holds one to it after a later session's receipt (#266).
    ...(steps.again ? [handover(steps.handovers, steps.receipt ? lastSession : session)] : []),
    ...(recipient.kind === "position" && steps.returned
      ? [returnEvent({ id, position: recipient.position, envelope: envelope("return") })]
      : []),
  ];
}

/** The return of `id` from `position`'s mailbox, made from what its creation in the property records. */
function returnEvent(returned: {
  readonly id: string;
  readonly position: PositionId;
  readonly envelope: Pick<DeliveryEvent, "stream" | "occurredAt" | "commandId">;
}): DeliveryEvent {
  const recipient = { kind: "position", position: returned.position } as const;
  const { sender, message, kind } = deliveryCreated(returned.id, recipient).payload;
  return {
    ...returned.envelope,
    type: "DeliveryReturned",
    v: 3,
    assertedBy: { kind: "control_plane" },
    payload: { sender, recipient: { ...recipient, reason: "owner_ended" }, message, kind },
  };
}

/**
 * The events in another order in which each delivery's own events keep
 * theirs, as a log in another order of its streams' commands would give them:
 * each event takes a drawn key, the keys of one stream are given to its
 * events in their order, and the events are sorted by key.
 */
function interleaved(events: readonly StoredEvent[], keys: readonly number[]): readonly StoredEvent[] {
  const byStream = new Map<string, number[]>();
  events.forEach((event, index) => {
    byStream.set(event.stream.id, [...(byStream.get(event.stream.id) ?? []), keys[index] ?? 0]);
  });
  for (const streamKeys of byStream.values()) streamKeys.sort((a, b) => a - b);
  const taken = new Map<string, number>();
  const keyed = events.map((event, index) => {
    const position = taken.get(event.stream.id) ?? 0;
    taken.set(event.stream.id, position + 1);
    return { event, key: byStream.get(event.stream.id)?.[position] ?? 0, index };
  });
  return keyed.sort((a, b) => a.key - b.key || a.index - b.index).map(({ event }) => event);
}

function fail(): never {
  throw new Error("No recipient");
}

/** The deliveries that have an event of `type`. */
function having(events: readonly StoredEvent[], type: DeliveryEvent["type"]): ReadonlySet<string> {
  return new Set(events.filter((event) => event.type === type).map((event) => event.stream.id));
}

/**
 * What each mailbox should list, read from the events alone: its own, by
 * sequence number, in the furthest state any of its events reached.
 */
function expected(events: readonly StoredEvent[]): readonly InboxPage[] {
  const handedOver = having(events, "DeliveryHandedOver");
  const receipts = having(events, "ReceiptAcked");
  const processed = having(events, "ProcessingAcked");
  const returned = having(events, "DeliveryReturned");
  const stateOf = (id: string): InboxState =>
    processed.has(id) ? "done" : receipts.has(id) ? "receipt_acked" : handedOver.has(id) ? "handed_over" : "created";
  return MAILBOXES.map((mailbox) => {
    const entries = events
      .filter((event) => event.type === "DeliveryCreated" && !returned.has(event.stream.id))
      .map((event) => ({ event, delivered: deliveryCreated(event.stream.id, recipientOf(event)) }))
      .filter(({ delivered }) => sameMailbox(mailbox, delivered.payload.recipient))
      .sort((a, b) => a.event.sequence - b.event.sequence)
      .map(
        ({ event, delivered }): InboxEntry => ({
          cursor: event.sequence,
          delivery: delivery(event.stream.id),
          message: delivered.payload.message,
          recipient: delivered.payload.recipient,
          sender: delivered.payload.sender,
          kind: delivered.payload.kind,
          bodyBytes: delivered.payload.bodyBytes,
          createdAt: event.occurredAt,
          state: stateOf(event.stream.id),
        }),
      );
    return { entries, next: entries.at(-1)?.cursor ?? 0 };
  });
}

/**
 * What each mailbox should list among its returns, read from the events
 * alone: each delivery returned from a mailbox, in the sender's, by the
 * sequence number of its return.
 */
function expectedReturns(events: readonly StoredEvent[]): readonly ReturnPage[] {
  return MAILBOXES.map((mailbox) => {
    const entries = events
      .filter((event) => event.type === "DeliveryReturned")
      .sort((a, b) => a.sequence - b.sequence)
      .flatMap((event): ReturnEntry[] => {
        const recipient = recipientOf(
          events.find((each) => each.type === "DeliveryCreated" && each.stream.id === event.stream.id) ?? fail(),
        );
        if (recipient.kind !== "position") throw new Error("A person's or a session's delivery returned");
        const { sender, message, kind } = deliveryCreated(event.stream.id, recipient).payload;
        if (
          !sameMailbox(mailbox, { kind: "position", position: sender.kind === "position" ? sender.position : fail() })
        ) {
          return [];
        }
        return [
          {
            cursor: event.sequence,
            delivery: delivery(event.stream.id),
            message,
            recipient: recipient.position,
            sender,
            kind,
            reason: "owner_ended",
            returnedAt: event.occurredAt,
          },
        ];
      });
    return { entries, next: entries.at(-1)?.cursor ?? 0 };
  });
}

/**
 * The unread mail of `position`'s session of `generation`, read from the
 * events alone: its deliveries with no processing ack and no receipt ack from
 * that session, an ack from another session or none counting as no ack.
 */
function expectedUnread(
  events: readonly StoredEvent[],
  read: { readonly position: PositionId; readonly generation: number | undefined },
): Unread {
  const unread = unreadDeliveries(events, read);
  const oldest = Math.min(...unread.map((event) => event.occurredAt));
  return unread.length === 0
    ? { kind: "none" }
    : { kind: "waiting", count: unread.length, oldestAt: made(instant(oldest)) };
}

/**
 * The deliveries a session has not acked, read from the events alone, as
 * `readUnacked` should list them: those {@link expectedUnread} counts, in the
 * order of their `DeliveryCreated`, which is their cursor's.
 */
function expectedUnacked(
  events: readonly StoredEvent[],
  read: { readonly position: PositionId; readonly generation: number },
): readonly string[] {
  return unreadDeliveries(events, read)
    .toSorted((one, other) => one.sequence - other.sequence)
    .map((event) => event.stream.id);
}

/** The `DeliveryCreated` events of the mail {@link expectedUnread} counts. */
function unreadDeliveries(
  events: readonly StoredEvent[],
  read: { readonly position: PositionId; readonly generation: number | undefined },
): readonly StoredEvent[] {
  const processed = having(events, "ProcessingAcked");
  const returned = having(events, "DeliveryReturned");
  const receiptOf = new Map(
    events.filter((event) => event.type === "ReceiptAcked").map((event) => [event.stream.id, generationOf(event)]),
  );
  const unread = events.filter(
    (event) =>
      event.type === "DeliveryCreated" &&
      sameMailbox(
        {
          kind: "position",
          position: read.position,
          ...(read.generation === undefined ? {} : { session: read.generation }),
        },
        recipientOf(event),
      ) &&
      !processed.has(event.stream.id) &&
      !returned.has(event.stream.id) &&
      !(receiptOf.has(event.stream.id) && receiptOf.get(event.stream.id) === read.generation),
  );
  return unread;
}

/** The generation a receipt ack records, absent for a person's. */
function generationOf(event: StoredEvent): number | undefined {
  const generation = event.payload.generation;
  return typeof generation === "number" ? generation : undefined;
}

/** The page of a mailbox's open mail that a page of its whole inbox holds. */
function openOf(page: InboxPage): InboxPage {
  const entries = page.entries.filter((entry) => entry.state !== "done");
  return { entries, next: entries.at(-1)?.cursor ?? 0 };
}

function recipientOf(event: StoredEvent): DeliveryRecipient<"owner"> {
  const recipient = RECIPIENTS.find((each) => JSON.stringify(each) === JSON.stringify(event.payload.recipient));
  if (recipient === undefined) throw new Error("An event to a recipient the property does not make");
  return recipient;
}

/**
 * Whether a read of `mailbox` gives mail for `recipient`: a position's read by
 * a session gives the position's mail and that session's own, and read by no
 * session, the position's alone.
 */
function sameMailbox(mailbox: Mailbox, recipient: DeliveryRecipient): boolean {
  switch (recipient.kind) {
    case "position":
      return mailbox.kind === "position" && recipient.position === mailbox.position;
    case "session":
      return (
        mailbox.kind === "position" &&
        recipient.position === mailbox.position &&
        recipient.generation === mailbox.session
      );
    case "person":
      return mailbox.kind === "person" && recipient.person === mailbox.person;
    default:
      return unreachable(recipient);
  }
}

describe("the inbox's projector", () => {
  it("gives every mailbox the same answer for the same events in two arrival orders that keep each delivery's own, the answer the events give", async () => {
    await world.inTransaction(async (core, tx) => {
      async function projectAndRead(events: readonly StoredEvent[]): Promise<{
        readonly pages: readonly InboxPage[];
        readonly directives: readonly OpenDirective[][];
        readonly unread: readonly Unread[];
        readonly unacked: readonly (readonly InboxEntry[])[];
        readonly returns: readonly ReturnPage[];
        readonly sent: readonly SendersList[];
      }> {
        await tx.exec("DELETE FROM inbox", []);
        await tx.exec("DELETE FROM inbox_returns", []);
        await core.projectEvents(tx, { projectors: [core.inboxProjector], events });
        const pages: InboxPage[] = [];
        for (const mailbox of MAILBOXES) pages.push(await core.readInbox(tx, { mailbox, after: 0, limit: 100 }));
        for (const mailbox of MAILBOXES)
          pages.push(await core.readOpenDeliveries(tx, { mailbox, after: 0, limit: 100 }));
        // The relied grant is in no inbox answer, so the directives a plan reads are compared too.
        const directives: OpenDirective[][] = [];
        for (const position of [LEAD, WORKER]) directives.push([...(await readOpenDirectives(tx, position))]);
        // The receipt's generation is in no inbox answer either, so the unread mail of each session is compared too.
        const unread: Unread[] = [];
        for (const position of [LEAD, WORKER]) {
          for (const generation of [undefined, 1, 2])
            unread.push(await readUnread(tx, { now: GIVEN_AT, position, generation }));
        }
        // Each session's unacked notices through its last cursor, in pages of two, are as many as its unread mail.
        const unacked: (readonly InboxEntry[])[] = [];
        for (const position of [LEAD, WORKER]) {
          for (const generation of [1, 2]) {
            const through = await lastCursor(tx, { kind: "position", position, session: generation });
            const listed: InboxEntry[] = [];
            let after = 0;
            for (;;) {
              const page = await readUnacked(tx, { now: GIVEN_AT, position, generation, after, through, limit: 2 });
              listed.push(...page.entries);
              if (page.entries.length < 2) break;
              after = page.next;
            }
            const counted = await readUnread(tx, { now: GIVEN_AT, position, generation });
            expect(listed.length).toBe(counted.kind === "none" ? 0 : counted.count);
            unacked.push(listed);
          }
        }
        const returns: ReturnPage[] = [];
        for (const mailbox of MAILBOXES) returns.push(await readReturns(tx, { mailbox, after: 0, limit: 100 }));
        // The sender's columns are in no inbox answer, so each sender's list is compared too.
        const sent = await everySendersList(tx);
        return { pages, directives, unread, unacked, returns, sent };
      }
      await fc.assert(
        fc.asyncProperty(
          deliveries.chain((events) => {
            const keys = fc.array(fc.nat(1_000), { minLength: events.length, maxLength: events.length });
            return fc.tuple(fc.constant(events), keys, keys);
          }),
          async ([events, oneOrder, another]) => {
            const first = await projectAndRead(interleaved(events, oneOrder));
            const second = await projectAndRead(interleaved(events, another));
            expect(second).toEqual(first);
            const inbox = expected(events);
            expect(first.pages).toEqual([...inbox, ...inbox.map(openOf)]);
            expect(first.returns).toEqual(expectedReturns(events));
            // Each session's list holds what it sent, newest first, and nothing another sent.
            // A returned delivery is in no inbox, so the sender's list is read from the inbox and the returns,
            // in the order of each delivery's creation in the log.
            const createdAt = new Map(
              events
                .filter((event) => event.type === "DeliveryCreated")
                .map((event) => [event.stream.id, event.sequence]),
            );
            // A session's read gives its position's mail too, so each delivery is taken once.
            const sentBy = [
              ...new Map(
                inbox
                  .flatMap((page) => page.entries)
                  .map(({ delivery, sender, state }) => [delivery, { delivery, sender, state }] as const),
              ).values(),
              ...expectedReturns(events).flatMap((page) =>
                page.entries.map(({ delivery, sender }) => ({ delivery, sender, state: "returned" })),
              ),
            ].toSorted((a, b) => (createdAt.get(b.delivery) ?? fail()) - (createdAt.get(a.delivery) ?? fail()));
            expect(
              first.sent.map((list) => list.pages.flatMap((page) => page.entries.map((entry) => entry.delivery))),
            ).toEqual(
              first.sent.map(({ position, generation, filter }) =>
                sentBy
                  .filter(
                    ({ sender, state }) =>
                      sender.kind === "position" &&
                      sender.position === position &&
                      sender.generation === generation &&
                      (filter === "all" || state === "created" || state === "handed_over"),
                  )
                  .map(({ delivery }) => delivery),
              ),
            );
            expect(first.unread).toEqual(
              [LEAD, WORKER].flatMap((position) =>
                [undefined, 1, 2].map((generation) => expectedUnread(events, { position, generation })),
              ),
            );
            // The deliveries each session's pages list are those the events leave it unacked, in cursor order.
            expect(first.unacked.map((listed) => listed.map((entry) => entry.delivery))).toEqual(
              [LEAD, WORKER].flatMap((position) =>
                [1, 2].map((generation) => expectedUnacked(events, { position, generation })),
              ),
            );
            // A plan reads every session's directives with the position's, so the worker's
            // are those its two sessions' reads give, each delivery once, in cursor order.
            const pageOf = (mailbox: Mailbox) => inbox[MAILBOXES.indexOf(mailbox)] ?? fail();
            const workers = [
              ...new Map(
                [WORKERS_FIRST, WORKERS_SECOND]
                  .flatMap((mailbox) => pageOf(mailbox).entries)
                  .map((entry) => [entry.delivery, entry]),
              ).values(),
            ].toSorted((a, b) => a.cursor - b.cursor);
            expect(first.directives).toEqual(
              [pageOf(LEADS), { entries: workers, next: workers.at(-1)?.cursor ?? 0 }].map((page) =>
                openOf(page).entries.map((entry) => ({
                  delivery: entry.delivery,
                  message: entry.message,
                  sender: entry.sender,
                  createdAt: entry.createdAt,
                  relied: {
                    holder: { kind: "membership", membership: { team: "payments", role: "lead" } },
                    grantKind: "direct",
                  },
                })),
              ),
            );
          },
        ),
      );
    });
  }, 30_000);
});

/**
 * What each sender's list gives: every session of the two positions, both
 * filters, in pages of two so a page's bound and `more` are compared too.
 */
async function everySendersList(tx: StorageTransaction): Promise<readonly SendersList[]> {
  const lists: SendersList[] = [];
  for (const position of [LEAD, WORKER]) {
    for (const generation of [1, 2]) {
      for (const filter of ["all", "receipt_not_acked"] as const) {
        const pages: SentPage[] = [];
        let before: number | undefined;
        for (;;) {
          const page = await readSent(tx, { by: { position, generation }, before, limit: 2, filter });
          pages.push(page);
          const last = page.entries.at(-1);
          if (!page.more || last === undefined) break;
          before = last.cursor;
        }
        lists.push({ position, generation, filter, pages });
      }
    }
  }
  return lists;
}

type SendersList = {
  readonly position: PositionId;
  readonly generation: number;
  readonly filter: "all" | "receipt_not_acked";
  readonly pages: readonly SentPage[];
};

/** Deletes the inbox's recorded version, so the next call's opening of the workspace rebuilds it. */
async function rebuildOnNextOpen(): Promise<void> {
  await world.unopened((_core, host) =>
    host.storage.transaction((tx) => tx.exec("DELETE FROM projector_versions WHERE projector = 'inbox'", [])),
  );
}

/** Every mailbox the world's sends reach, read in full. */
async function everyMailbox(): Promise<readonly InboxPage[]> {
  const pages: InboxPage[] = [];
  for (const mailbox of [LEADS, WORKERS, ADAS, { kind: "person", person: "grace" } satisfies Mailbox]) {
    pages.push(await world.inbox(mailbox));
  }
  return pages;
}

/** The directives a plan reads for each position, which hold the relied grant no inbox answer gives. */
async function everyPositionsDirectives(): Promise<readonly (readonly OpenDirective[])[]> {
  return world.inTransaction(async (_core, tx) => [
    await readOpenDirectives(tx, LEAD),
    await readOpenDirectives(tx, WORKER),
  ]);
}

/**
 * The worker's unread mail for its session and for a later one, which hold
 * the receipt's generation that no other answer gives.
 */
async function workersUnread(): Promise<readonly Unread[]> {
  return world.inTransaction(async (_core, tx) => [
    await readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: 1 }),
    await readUnread(tx, { now: GIVEN_AT, position: WORKER, generation: 2 }),
  ]);
}

describe("rebuilding the inbox", () => {
  beforeEach(async () => {
    await world.given(ownerBound("grace"));
    await sent(send({ commandId: command("a") }), "a");
    await sent(workerInformsLead("b"), "b");
    await sent(leadInformsOwners("c"), "c");
    await sent(adaDirectsWorker("d"), "d");
  });

  it("gives the same answer over its rows, and after they are deleted", async () => {
    const [acked] = ids(await world.inbox(WORKERS));
    if (acked === undefined) throw new Error("The worker has no mail");
    await workedOn(acked, "receipt");
    const before = await everyMailbox();
    expect(before.map((page) => page.entries.length)).toEqual([1, 2, 1, 1]);
    const directivesBefore = await everyPositionsDirectives();
    expect(directivesBefore.map((listed) => listed.length)).toEqual([0, 2]);
    const unreadBefore = await workersUnread();
    expect(unreadBefore.map((unread) => (unread.kind === "waiting" ? unread.count : 0))).toEqual([1, 2]);
    const sentBefore = await world.inTransaction((_core, tx) => everySendersList(tx));
    expect(sentBefore.map((list) => list.pages.flatMap((page) => page.entries).length)).toEqual([
      3, 2, 0, 0, 1, 1, 0, 0,
    ]);

    await world.inTransaction((core, tx) =>
      core.rebuildProjector(tx, { projector: core.inboxProjector, at: made(instant(9_000)) }),
    );
    expect(await everyMailbox()).toEqual(before);
    expect(await everyPositionsDirectives()).toEqual(directivesBefore);
    expect(await workersUnread()).toEqual(unreadBefore);
    expect(await world.inTransaction((_core, tx) => everySendersList(tx))).toEqual(sentBefore);

    await world.exec("DELETE FROM inbox", []);
    expect((await everyMailbox()).every((page) => page.entries.length === 0)).toBe(true);
    expect(await everyPositionsDirectives()).toEqual([[], []]);
    expect(await workersUnread()).toEqual([{ kind: "none" }, { kind: "none" }]);

    await world.inTransaction((core, tx) =>
      core.rebuildProjector(tx, { projector: core.inboxProjector, at: made(instant(9_000)) }),
    );
    expect(await everyMailbox()).toEqual(before);
    expect(await everyPositionsDirectives()).toEqual(directivesBefore);
    expect(await workersUnread()).toEqual(unreadBefore);
    expect(await world.inTransaction((_core, tx) => everySendersList(tx))).toEqual(sentBefore);
  });

  it("is done when the workspace is opened and no version is recorded, from deliveries appended without a projection", async () => {
    const before = await everyMailbox();
    await world.given(deliveryCreated("given", { kind: "position", position: LEAD }));
    expect(ids(await world.inbox(LEADS))).toEqual(["b-2"]);

    await world.exec("DELETE FROM inbox", []);
    await rebuildOnNextOpen();

    const [leads, ...rest] = await everyMailbox();
    expect(ids(leads ?? fail())).toEqual(["b-2", "given"]);
    expect(rest).toEqual(before.slice(1));
    expect(
      await world.query("SELECT projector, version, rebuilt_at FROM projector_versions WHERE projector = 'inbox'"),
    ).toEqual([{ projector: "inbox", version: 8, rebuilt_at: GIVEN_AT }]);
  });

  // A rebuild reads the log 500 events at a time.
  it.each([500, 501])("reads every delivery of a log of %d events", async (length) => {
    const given = length - (await world.log()).length;
    await world.given(
      ...Array.from({ length: given }, (_, index) =>
        deliveryCreated(`page-${index}`, { kind: "person", person: "grace", role: "owner" }),
      ),
    );
    await rebuildOnNextOpen();

    expect(await world.log()).toHaveLength(length);
    expect(await world.query("SELECT COUNT(*) AS count FROM inbox")).toEqual([{ count: given + 5 }]);
    expect(await world.query("SELECT MAX(sequence) AS last FROM inbox")).toEqual([{ last: length }]);
  });

  it("reads the whole log, however many pages it takes", async () => {
    await world.given(
      ...Array.from({ length: 1_001 }, (_, index) =>
        deliveryCreated(`many-${index}`, { kind: "person", person: "grace", role: "owner" }),
      ),
    );
    await rebuildOnNextOpen();

    expect(await world.query("SELECT COUNT(*) AS count FROM inbox")).toEqual([{ count: 1_001 + 5 }]);
  }, 30_000);
});

describe("a projector's version", () => {
  const T1: Instant = made(instant(10_000));
  const T2: Instant = made(instant(20_000));
  const T3: Instant = made(instant(30_000));

  /** A second query model over delivery streams: one row per delivery, in a table the test makes. */
  function tally(core: Core): Projector<EventBody<DeliveryEvent>> {
    return {
      name: "tally",
      version: 1,
      source: core.Delivery,
      tables: ["tally"],
      project: (tx, event) => tx.exec("INSERT INTO tally (delivery_id) VALUES (?)", [event.stream.id]),
    };
  }

  /** Reads without opening the workspace, which would rebuild the inbox at the core's own version. */
  function rows(sql: string): Promise<readonly Readonly<Record<string, SqlValue>>[]> {
    return world.unopened((_core, host) => host.storage.transaction((tx) => tx.query(sql, [])));
  }
  function exec(sql: string): Promise<void> {
    return world.unopened((_core, host) => host.storage.transaction((tx) => tx.exec(sql, [])));
  }

  beforeEach(async () => {
    await sent(send({ commandId: command("a") }), "a");
    await sent(workerInformsLead("b"), "b");
    await world.exec("CREATE TABLE tally (delivery_id TEXT PRIMARY KEY)", []);
  });

  it("builds a projector never built, and leaves alone one whose version is unchanged", async () => {
    await exec("DELETE FROM inbox");

    await world.openProjections((core) => [core.inboxProjector, tally(core)], T1);

    expect(await rows("SELECT delivery_id FROM tally ORDER BY delivery_id")).toEqual([
      { delivery_id: "a-2" },
      { delivery_id: "b-2" },
    ]);
    expect(await rows("SELECT COUNT(*) AS count FROM inbox")).toEqual([{ count: 0 }]);
    expect(await rows("SELECT projector, version, rebuilt_at FROM projector_versions ORDER BY projector")).toEqual([
      { projector: "inbox", version: 8, rebuilt_at: GIVEN_AT },
      { projector: "tally", version: 1, rebuilt_at: T1 },
    ]);
  });

  it("when bumped, rebuilds that projector alone, and again when it goes back", async () => {
    await world.openProjections((core) => [core.inboxProjector, tally(core)], T1);
    await exec("DELETE FROM inbox");
    await exec("DELETE FROM tally");

    await world.openProjections((core) => [{ ...core.inboxProjector, version: 9 }, tally(core)], T2);

    expect(await rows("SELECT delivery_id FROM inbox ORDER BY sequence")).toEqual([
      { delivery_id: "a-2" },
      { delivery_id: "b-2" },
    ]);
    expect(await rows("SELECT COUNT(*) AS count FROM tally")).toEqual([{ count: 0 }]);
    expect(await rows("SELECT projector, version, rebuilt_at FROM projector_versions ORDER BY projector")).toEqual([
      { projector: "inbox", version: 9, rebuilt_at: T2 },
      { projector: "tally", version: 1, rebuilt_at: T1 },
    ]);

    await exec("DELETE FROM inbox");
    await world.openProjections((core) => [core.inboxProjector, tally(core)], T3);

    expect(await rows("SELECT COUNT(*) AS count FROM inbox")).toEqual([{ count: 2 }]);
    expect(
      await rows("SELECT projector, version, rebuilt_at FROM projector_versions WHERE projector = 'inbox'"),
    ).toEqual([{ projector: "inbox", version: 8, rebuilt_at: T3 }]);
  });

  it("forgets the version of a projector the code no longer holds, so it is rebuilt when it comes back", async () => {
    await world.openProjections((core) => [core.inboxProjector, tally(core)], T1);

    await world.openProjections((core) => [core.inboxProjector], T2);
    expect(await rows("SELECT projector FROM projector_versions")).toEqual([{ projector: "inbox" }]);

    await exec("DELETE FROM tally");
    await world.openProjections((core) => [core.inboxProjector, tally(core)], T3);
    expect(await rows("SELECT COUNT(*) AS count FROM tally")).toEqual([{ count: 2 }]);
    expect(
      await rows("SELECT projector, version, rebuilt_at FROM projector_versions WHERE projector = 'tally'"),
    ).toEqual([{ projector: "tally", version: 1, rebuilt_at: T3 }]);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses a version of %d", async (version) => {
    await expect(world.openProjections((core) => [{ ...core.inboxProjector, version }], T1)).rejects.toThrow(
      /not a positive integer/,
    );
  });

  it("refuses two projectors of one name", async () => {
    await expect(
      world.openProjections((core) => [core.inboxProjector, { ...tally(core), name: "inbox" }], T1),
    ).rejects.toThrow("Two projectors are named inbox");
  });

  it("throws on a recorded version that does not parse", async () => {
    await exec("UPDATE projector_versions SET version = 0 WHERE projector = 'inbox'");

    await expect(world.openProjections((core) => [core.inboxProjector], T1)).rejects.toThrow(
      "The version of projector inbox does not parse",
    );
  });
});

describe("a row the projector did not write", () => {
  beforeEach(async () => {
    await sent(send(), "id");
  });

  it("throws when its mailbox is not its recipient's", async () => {
    await world.exec(`UPDATE inbox SET mailbox = ?`, [JSON.stringify(["position", LEAD])]);

    await expect(world.inbox(LEADS)).rejects.toThrow("is keyed to another mailbox than its recipient's");
  });

  it("throws on a state the inbox does not know", async () => {
    await world.exec("UPDATE inbox SET state = 'read'", []);

    await expect(world.inbox(WORKERS)).rejects.toThrow("An inbox row does not parse");
  });
});

describe("the directives a plan reads", () => {
  async function directives(position = WORKER): Promise<readonly OpenDirective[]> {
    return world.inTransaction((_core, tx) => readOpenDirectives(tx, position));
  }

  it("are a position's directives with no processing ack, each with the grant its stamp names", async () => {
    for (const id of ["a", "b", "c", "d"]) await sent(send({ commandId: command(id) }), id);
    await sent(adaDirectsWorker("e"), "e");
    await workedOn("b-2", "fetched");
    await workedOn("c-2", "receipt");
    await workedOn("d-2", "processed");

    const listed = await directives();
    expect(listed.map((directive) => directive.delivery)).toEqual(["a-2", "b-2", "c-2", "e-2"]);
    expect(listed.map((directive) => directive.relied)).toEqual([
      ...Array.from({ length: 3 }, () => ({
        holder: { kind: "membership", membership: { team: "payments", role: "lead" } },
        grantKind: "direct",
      })),
      { holder: { kind: "person_role", role: "owner" }, grantKind: "direct" },
    ]);
    expect(listed[0]).toEqual({
      delivery: "a-2",
      message: "a-1",
      sender: { kind: "position", position: LEAD, generation: 1 },
      createdAt: 5_000,
      relied: listed[0]?.relied,
    });
  });

  it("leave out an inform, and another position's mail", async () => {
    await sent(workerInformsLead("a"), "a");
    await sent(send({ commandId: command("b"), to: { kind: "position", position: LEAD } }), "b");

    expect(await directives(LEAD)).toEqual([
      expect.objectContaining({ delivery: "b-2", sender: { kind: "position", position: LEAD, generation: 1 } }),
    ]);
    expect(await directives(WORKER)).toEqual([]);
  });

  it("keep the grant out of every answer a mailbox gives", async () => {
    await sent(send({ commandId: command("a") }), "a");
    const [entry] = (await world.inbox(WORKERS)).entries;

    expect(Object.hasOwn(entry ?? fail(), "relied")).toBe(false);
    for (const page of [await world.inbox(WORKERS), await world.open(WORKERS), await world.inbox(LEADS)]) {
      expect(JSON.stringify(page)).not.toMatch(/grantKind|membership|person_role/);
    }
  });

  it("keep the generation of the receipt's session, found in a workspace written before the inbox kept it, once it is opened", async () => {
    await sent(send({ commandId: command("a") }), "a");
    const [handover, receipt] = processedEvents("a-2");
    await world.given(handover ?? fail(), receipt ?? fail());
    // As a workspace stood before step 11: no column for the receipt's
    // generation, and the inbox at version 2.
    await world.unopened((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("DROP INDEX person_sent", []);
        await tx.exec("DROP INDEX inbox_collection", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN collect_by", []);
        await tx.exec("ALTER TABLE command_outcomes DROP COLUMN request_fingerprint", []);
        await tx.exec("DROP TABLE group_positions", []);
        await tx.exec("DROP TABLE position_names", []);
        // Step 27's indexes, the parts of a session's unread mail.
        for (const index of ["inbox_unreceipted", "inbox_receipted"]) await tx.exec(`DROP INDEX ${index}`, []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN receipt_generation", []);
        // Step 12's and 13's columns too, step 13's index, and the list's version, which their open rebuilds.
        await tx.exec("ALTER TABLE position_list DROP COLUMN topology_version", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN draining_since", []);
        await tx.exec("DROP INDEX position_list_by_key", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN retired_in", []);
        await tx.exec("DELETE FROM projector_versions WHERE projector = 'position_list'", []);
        await tx.exec("DROP TABLE inbox_returns", []);
        await tx.exec(UNDO_INBOX_OPEN[0], []);
        await tx.exec(UNDO_INBOX_OPEN[1], []);
        // Step 16's column too, the session's link.
        await tx.exec("ALTER TABLE last_heard DROP COLUMN link", []);
        await tx.exec("DROP TABLE due", []);
        // Step 18's column too, the drain's last instant.
        await tx.exec("ALTER TABLE position_list DROP COLUMN drain_ends_by", []);
        // Step 19's index and columns too, the sender's.
        await tx.exec("DROP INDEX inbox_by_sender", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_mailbox", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_generation", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_generation", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_asked_at", []);
        // Step 21's column, the recipient session's.
        await tx.exec("ALTER TABLE inbox DROP COLUMN recipient_generation", []);
        // Step 22's tables, the counts of sending.
        for (const table of ["send_counts", "send_not_taken", "index_versions"])
          await tx.exec(`DROP TABLE ${table}`, []);
        // Step 23's table, the refusals told at a limit.
        await tx.exec("DROP TABLE send_limit_told", []);
        // Step 24's table, whether the workspace is closed.
        await tx.exec("DROP TABLE workspace_closed", []);
        // Step 25's column and table, the standing invites'.
        await tx.exec("ALTER TABLE position_list DROP COLUMN joined_by", []);
        await tx.exec("DROP TABLE standing_invites", []);
        await tx.exec("DROP TABLE message_others", []);
        await olderMigrations(tx, 11);
        await tx.exec("UPDATE projector_versions SET version = 2 WHERE projector = 'inbox'", []);
      }),
    );

    expect(await world.query("SELECT delivery_id, state, receipt_generation FROM inbox")).toEqual([
      { delivery_id: "a-2", state: "receipt_acked", receipt_generation: 1 },
    ]);
    expect(await world.query("SELECT projector, version FROM projector_versions WHERE projector = 'inbox'")).toEqual([
      { projector: "inbox", version: 8 },
    ]);
  });

  it("say done for a delivery processed in a workspace written before the word, once it is opened", async () => {
    for (const id of ["a", "b"]) await sent(send({ commandId: command(id) }), id);
    await world.given(...processedEvents("b-2"));
    // As a workspace stood before step 15: the old word in the rows and the
    // index, and the inbox at version 4.
    await world.unopened((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("DROP INDEX person_sent", []);
        await tx.exec("DROP INDEX inbox_collection", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN collect_by", []);
        await tx.exec("ALTER TABLE command_outcomes DROP COLUMN request_fingerprint", []);
        await tx.exec("DROP TABLE group_positions", []);
        await tx.exec("DROP TABLE position_names", []);
        // Step 27's indexes, the parts of a session's unread mail.
        for (const index of ["inbox_unreceipted", "inbox_receipted"]) await tx.exec(`DROP INDEX ${index}`, []);
        await tx.exec("UPDATE inbox SET state = 'processing_acked' WHERE state = 'done'", []);
        await tx.exec(UNDO_INBOX_OPEN[0], []);
        await tx.exec(UNDO_INBOX_OPEN[1], []);
        // Step 16's column too, the session's link.
        await tx.exec("ALTER TABLE last_heard DROP COLUMN link", []);
        await tx.exec("DROP TABLE due", []);
        // Step 18's column too, the drain's last instant.
        await tx.exec("ALTER TABLE position_list DROP COLUMN drain_ends_by", []);
        // Step 19's index and columns too, the sender's.
        await tx.exec("DROP INDEX inbox_by_sender", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_mailbox", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_generation", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_generation", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_asked_at", []);
        // Step 21's column, the recipient session's.
        await tx.exec("ALTER TABLE inbox DROP COLUMN recipient_generation", []);
        // Step 22's tables, the counts of sending.
        for (const table of ["send_counts", "send_not_taken", "index_versions"])
          await tx.exec(`DROP TABLE ${table}`, []);
        // Step 23's table, the refusals told at a limit.
        await tx.exec("DROP TABLE send_limit_told", []);
        // Step 24's table, whether the workspace is closed.
        await tx.exec("DROP TABLE workspace_closed", []);
        // Step 25's column and table, the standing invites'.
        await tx.exec("ALTER TABLE position_list DROP COLUMN joined_by", []);
        await tx.exec("DROP TABLE standing_invites", []);
        await tx.exec("DROP TABLE message_others", []);
        await olderMigrations(tx, 15);
        await tx.exec("UPDATE projector_versions SET version = 4 WHERE projector = 'inbox'", []);
      }),
    );

    expect(await world.query("SELECT delivery_id, state FROM inbox ORDER BY sequence")).toEqual([
      { delivery_id: "a-2", state: "created" },
      { delivery_id: "b-2", state: "done" },
    ]);
    expect(await world.query("SELECT name FROM sqlite_schema WHERE name LIKE 'inbox_o%'")).toEqual([
      { name: "inbox_open" },
    ]);
    expect(ids(await world.open(WORKERS))).toEqual(["a-2"]);
  });

  it("are found in a workspace written before the inbox kept the grant, once it is opened", async () => {
    await sent(send({ commandId: command("a") }), "a");
    // As a workspace stood before step 9: no column for the grant, none of the
    // steps after it, and the inbox at version 1.
    await world.unopened((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("DROP INDEX person_sent", []);
        await tx.exec("DROP INDEX inbox_collection", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN collect_by", []);
        await tx.exec("ALTER TABLE command_outcomes DROP COLUMN request_fingerprint", []);
        await tx.exec("DROP TABLE group_positions", []);
        await tx.exec("DROP TABLE position_names", []);
        // Step 27's indexes, the parts of a session's unread mail.
        for (const index of ["inbox_unreceipted", "inbox_receipted"]) await tx.exec(`DROP INDEX ${index}`, []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN relied", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN receipt_generation", []);
        await tx.exec("ALTER TABLE last_heard DROP COLUMN asked_at", []);
        // Step 12's and 13's columns too, step 13's index, and the list's version, which their open rebuilds.
        await tx.exec("ALTER TABLE position_list DROP COLUMN topology_version", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN draining_since", []);
        await tx.exec("DROP INDEX position_list_by_key", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN retired_in", []);
        await tx.exec("DELETE FROM projector_versions WHERE projector = 'position_list'", []);
        await tx.exec("DROP TABLE inbox_returns", []);
        await tx.exec(UNDO_INBOX_OPEN[0], []);
        await tx.exec(UNDO_INBOX_OPEN[1], []);
        // Step 16's column too, the session's link.
        await tx.exec("ALTER TABLE last_heard DROP COLUMN link", []);
        await tx.exec("DROP TABLE due", []);
        // Step 18's column too, the drain's last instant.
        await tx.exec("ALTER TABLE position_list DROP COLUMN drain_ends_by", []);
        // Step 19's index and columns too, the sender's.
        await tx.exec("DROP INDEX inbox_by_sender", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_mailbox", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_generation", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_generation", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_asked_at", []);
        // Step 21's column, the recipient session's.
        await tx.exec("ALTER TABLE inbox DROP COLUMN recipient_generation", []);
        // Step 22's tables, the counts of sending.
        for (const table of ["send_counts", "send_not_taken", "index_versions"])
          await tx.exec(`DROP TABLE ${table}`, []);
        // Step 23's table, the refusals told at a limit.
        await tx.exec("DROP TABLE send_limit_told", []);
        // Step 24's table, whether the workspace is closed.
        await tx.exec("DROP TABLE workspace_closed", []);
        // Step 25's column and table, the standing invites'.
        await tx.exec("ALTER TABLE position_list DROP COLUMN joined_by", []);
        await tx.exec("DROP TABLE standing_invites", []);
        await tx.exec("DROP TABLE message_others", []);
        await olderMigrations(tx, 9);
        await tx.exec("UPDATE projector_versions SET version = 1 WHERE projector = 'inbox'", []);
      }),
    );

    expect((await directives()).map((directive) => [directive.delivery, directive.relied.grantKind])).toEqual([
      ["a-2", "direct"],
    ]);
    expect(await world.query("SELECT projector, version FROM projector_versions WHERE projector = 'inbox'")).toEqual([
      { projector: "inbox", version: 8 },
    ]);
  });
});
