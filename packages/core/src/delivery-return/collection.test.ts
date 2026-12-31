import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  BUILD,
  bound,
  created,
  delivery,
  deliveryCreated,
  LEAD,
  type MessageWorld,
  messageWorld,
  SPARE,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { countDeliveries } from "../delivery/delivery-counts.ts";
import { DUE_PAGE } from "../due/due.ts";
import { readForReceive, readUnacked, readUnread } from "../inbox/inbox.ts";
import { handOverWaiting } from "../mailbox/mailbox.ts";
import { storeMessageBody } from "../message-body/message-body.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import { parseGroupKey, parsePositionKey, positionName } from "../topology-document/topology-names.ts";
import { expireCollection, returnReplacedSessionMail } from "./delivery-return.ts";

const caller = { kind: "position", position: WORKER, generation: 1 } as const;
const request = { topology: BUILD, caller, delivery: delivery("one") };
const receipt = { ...request, commandId: command("receipt") };
const deadline = 6000;
const expired = { ok: false, error: { code: "delivery_collection_expired" } };
let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld();
  await world.given(teamApplied(), created(LEAD, "lead"), created(WORKER, "worker"), bound(LEAD, 1), bound(WORKER, 1));
});
afterEach(() => world.dispose());

// Exercise the live append and index path independently of the send command.
function creation(id: string, by: number, named: boolean, position = WORKER) {
  const recipient = named
    ? { kind: "session" as const, position, generation: 1 }
    : { kind: "position" as const, position };
  const created = deliveryCreated(id, recipient);
  return { ...created, v: 4 as const, payload: { ...created.payload, collectBy: made(instant(by)) } };
}

async function limited(id = "one", by = deadline, named = false, position = WORKER) {
  const event = creation(id, by, named, position);
  const result = await world.unopened((core, host) =>
    core.handle(host.storage, {
      handler: {
        name: "CreateLimited",
        error: z.never(),
        streams: () => ({ reads: [event.stream], writes: [event.stream] }),
        async decide(models) {
          await models.load(core.Delivery, delivery(id));
          return core.ok([event]);
        },
        async writeIndexes(tx, { events }) {
          await countDeliveries(tx, events, "append");
        },
      },
      command: { commandId: event.commandId },
      context: sendingAt(5000),
    }),
  );
  expect(result.ok).toBe(true);
}
const marks = () => world.query("SELECT stream_id,due_at FROM due WHERE kind = 'collection' ORDER BY stream_id", []);
const returns = async () => (await world.log()).filter((event) => event.type === "DeliveryReturned");
const receive = (at: number, after = 0) =>
  world.receive({ topology: BUILD, caller, after, returns: "given" }, sendingAt(at, `receive-${at}`));
const alarm = (at: number) =>
  world.unopened((core, host) =>
    core.runDue(host, {
      context: sendingAt(at, `alarm-${at}`),
      passedOver: ({ error }) => {
        throw error;
      },
    }),
  );

it.each([false, true])("a receipt at the deadline protects processing and replay, named session %s", async (named) => {
  await limited("one", deadline, named);
  expect(await marks()).toEqual([{ stream_id: "one", due_at: deadline + 1 }]);
  expect(await receive(deadline - 1)).toMatchObject({ ok: true, value: { notices: [{ delivery: "one" }] } });
  await alarm(deadline);
  expect(await returns()).toEqual([]);
  expect(await world.ackReceipt(receipt, sendingAt(deadline))).toEqual({ ok: true, value: undefined });
  expect(await marks()).toEqual([]);
  await alarm(deadline + 1);
  expect(await world.ackReceipt(receipt, sendingAt(deadline + 2))).toEqual({ ok: true, value: undefined });
  expect(await world.ackProcessing({ ...receipt, commandId: command("done") }, sendingAt(deadline + 3))).toMatchObject({
    ok: true,
  });
  expect(await returns()).toEqual([]);
});

it.each(["fetch", "receipt", "reply", "alarm"])(
  "a late %s commits one named-session return and never accepts a backdated receipt",
  async (route) => {
    await limited("one", deadline, true);
    await receive(deadline);
    const late = sendingAt(deadline + 1, "late");
    expect(await world.fetch({ ...request, caller: { ...caller, position: LEAD } }, late)).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
    expect(await returns()).toEqual([]);
    if (route === "fetch") expect(await world.fetch(request, late)).toEqual(expired);
    if (route === "receipt") expect(await world.ackReceipt(receipt, late)).toEqual(expired);
    if (route === "reply")
      expect(
        await world.unopened((core, host) =>
          core.replyMessage(host, {
            command: {
              commandId: command("reply"),
              topology: BUILD,
              source: request.delivery,
              sender: caller,
              kind: "inform",
              body: "Received",
              to: { kind: "session", position: LEAD, generation: 1 },
            },
            context: late,
          }),
        ),
      ).toEqual(expired);
    if (route === "alarm") await alarm(deadline + 1);
    expect(await marks()).toEqual([]);
    expect(await returns()).toMatchObject([
      {
        v: 4,
        assertedBy: { kind: "control_plane" },
        payload: {
          recipient: { kind: "session", position: WORKER, generation: 1, reason: "collection_expired", taken: false },
        },
      },
    ]);
    expect(await world.ackReceipt({ ...receipt, commandId: command("backdated") }, sendingAt(deadline))).toEqual(
      expired,
    );
    await alarm(deadline + 1000);
    expect(await returns()).toHaveLength(1);
    expect(world.notices()).toEqual([LEAD]);
  },
);

it.each([16, 17])("finishes at most sixteen of %i expired behind the cursor and offers later mail", async (count) => {
  for (let i = 0; i < count; i++) await limited(`old-${i}`, 5000, i % 2 === 1);
  const before = await receive(5000);
  if (!before.ok) throw new Error(before.error.code);
  expect(before.value.notices).toHaveLength(count);
  await limited("waiting", deadline);
  const unread = await world.inTransaction((_, tx) =>
    readUnread(tx, { position: WORKER, generation: 1, now: made(instant(5001)) }),
  );
  expect(unread).toMatchObject({ count: 1, earliestCollectBy: deadline });
  expect(await receive(5001, before.value.next)).toMatchObject({
    ok: true,
    value: { notices: [{ delivery: "waiting" }] },
  });
  expect((await returns()).map((event) => event.stream.id)).toEqual(Array.from({ length: 16 }, (_, i) => `old-${i}`));
  expect(await marks()).toHaveLength(count - 16 + 1);
  expect(await receive(5002)).toMatchObject({ ok: true, value: { notices: [{ delivery: "waiting" }] } });
  expect(await returns()).toHaveLength(count);
  expect(await marks()).toEqual([{ stream_id: "waiting", due_at: deadline + 1 }]);
});

it.each(["hand_over", "session_replaced"] as const)(
  "keeps a committed %s return and clears the deadline",
  async (reason) => {
    await limited("one", deadline, reason === "session_replaced");
    const context = sendingAt(deadline + 10, "competing");
    if (reason === "hand_over") {
      await world.given({
        type: "PositionDrainApplied",
        v: 2,
        stream: { kind: "position", id: WORKER },
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(deadline)),
        commandId: command("apply-again"),
        payload: { topologyVersion: 2, generation: 1 },
      });
      const ended = await world.unopened((core, host) =>
        core.handOver(host, { command: { commandId: command("hand-over"), position: WORKER, generation: 1 }, context }),
      );
      expect(ended).toMatchObject({ ok: true });
    } else {
      await world.given(bound(WORKER, 2));
      await world.unopened((_, host) => returnReplacedSessionMail(host, { position: WORKER, context }));
    }
    expect(await marks()).toEqual([]);
    await alarm(deadline + 20);
    expect(await returns()).toMatchObject([{ payload: { recipient: { reason } } }]);
  },
);

it("keeps expiry when a session is later replaced", async () => {
  await limited("one", deadline, true);
  await alarm(deadline + 1);
  await world.given(bound(WORKER, 2));
  await world.unopened((_, host) =>
    returnReplacedSessionMail(host, { position: WORKER, context: sendingAt(deadline + 2, "replace") }),
  );
  expect(await returns()).toMatchObject([{ payload: { recipient: { reason: "collection_expired", taken: false } } }]);
});

it("repairs an early mark and removes a stale one after receipt", async () => {
  await limited();
  await world.exec("UPDATE due SET due_at = ? WHERE kind = 'collection'", [deadline - 1]);
  await alarm(deadline - 1);
  expect(await marks()).toEqual([{ stream_id: "one", due_at: deadline + 1 }]);
  await receive(deadline);
  await world.ackReceipt(receipt, sendingAt(deadline));
  await world.exec("INSERT INTO due (kind,stream_id,due_at) VALUES ('collection','one',?)", [deadline + 1]);
  await alarm(deadline + 2);
  expect(await marks()).toEqual([]);
  expect(await returns()).toEqual([]);
});

it("rolls the return back with its mark and can finish after interruption", async () => {
  await limited();
  await world.exec(
    "CREATE TRIGGER interrupt_collection BEFORE DELETE ON due WHEN OLD.kind = 'collection' BEGIN SELECT RAISE(ABORT, 'interrupted collection'); END",
  );
  await expect(receive(deadline + 1)).rejects.toThrow(/interrupted collection/);
  expect(await marks()).toHaveLength(1);
  expect(await returns()).toEqual([]);
  await world.exec("DROP TRIGGER interrupt_collection");
  await alarm(deadline + 2);
  expect(await marks()).toEqual([]);
  expect(await returns()).toHaveLength(1);
});

it("returns a group position's overdue mail with the current generation and no receipt", async () => {
  const base = created(SPARE, "worker");
  await world.given(
    {
      ...base,
      payload: {
        ...base.payload,
        key: made(parsePositionKey("payments/builders.maple-otter")),
        origin: {
          kind: "join",
          group: made(parseGroupKey("payments/builders")),
          name: made(positionName("maple-otter")),
          credential: { kind: "role_invite", id: made(roleInviteId("invite-1")) },
        },
      },
    },
    bound(SPARE, 1),
  );
  await limited("group-mail", deadline, false, SPARE);
  await alarm(deadline + 1);
  expect(await returns()).toMatchObject([
    {
      payload: {
        recipient: {
          kind: "group_position",
          position: SPARE,
          generation: 1,
          reason: "collection_expired",
          taken: false,
        },
      },
    },
  ]);
});

it("hides expired overflow before paging and from unacked listings without an alarm", async () => {
  for (let i = 0; i < 17; i++) await limited(`elapsed-${i}`, 5000);
  await limited("waiting");
  const now = made(instant(5001));
  const page = await world.inTransaction((_, tx) =>
    readForReceive(tx, { mailbox: { kind: "position", position: WORKER, session: 1 }, after: 0, limit: 1, now }),
  );
  expect(page.entries.map((e) => e.delivery)).toEqual(["waiting"]);
  expect(page.expired).toHaveLength(16);
  const unacked = await world.inTransaction((_, tx) =>
    readUnacked(tx, { position: WORKER, generation: 1, after: 0, through: page.next, limit: 1, now }),
  );
  expect(unacked.entries.map((e) => e.delivery)).toEqual(["waiting"]);
  expect(await returns()).toEqual([]);
});

it("finishes both queues in order while fresh mail arrives, without skipping visible cursors", async () => {
  for (let i = 0; i < 17; i++) {
    await limited(`position-${i}`, 5000);
    await limited(`session-${i}`, 5000, true);
    if (i === 4) await limited("first-live", deadline, true);
  }
  await limited("second-live");
  const now = made(instant(5001));
  const page = (after: number) =>
    world.inTransaction((_, tx) =>
      readForReceive(tx, { mailbox: { kind: "position", position: WORKER, session: 1 }, after, limit: 1, now }),
    );
  const first = await page(0);
  expect(first.entries.map((entry) => entry.delivery)).toEqual(["first-live"]);
  expect((await page(first.next)).entries.map((entry) => entry.delivery)).toEqual(["second-live"]);
  for (const [i, n] of [16, 32, 34].entries()) {
    await limited(`fresh-${i}`, deadline, true);
    const read = await receive(5001 + i);
    if (!read.ok) throw new Error(read.error.code);
    expect(read.value.notices.map((each) => each.delivery)).toEqual([
      "first-live",
      "second-live",
      ...Array.from({ length: i + 1 }, (_, j) => `fresh-${j}`),
    ]);
    expect((await returns()).map((event) => event.stream.id)).toEqual(
      Array.from({ length: n }, (_, j) => `${j % 2 === 0 ? "position" : "session"}-${Math.floor(j / 2)}`),
    );
  }
});

it("rebuilds counts and inbox without resetting retries or rearming completed returns", async () => {
  await limited();
  await world.exec("UPDATE due SET due_at = ? WHERE kind = 'collection'", [deadline + 100]);
  const rebuild = async () => {
    await world.inTransaction(async (_, tx) => {
      await tx.exec("DELETE FROM index_versions WHERE name = 'send_counts'", []);
      await tx.exec("DELETE FROM projector_versions WHERE projector = 'inbox'", []);
    });
    return marks();
  };
  expect(await rebuild()).toEqual([{ stream_id: "one", due_at: deadline + 100 }]);
  await alarm(deadline + 100);
  expect(await rebuild()).toEqual([]);
  expect(await returns()).toHaveLength(1);
});

it("clears several full pages by alarm alone without counting any of the backlog as unread", async () => {
  const count = 2 * DUE_PAGE + 1;
  await world.given(...Array.from({ length: count }, (_, i) => creation(`due-${i}`, deadline, i % 2 === 1)));
  const log = await world.log();
  await world.inTransaction(async (_, tx) => {
    await countDeliveries(tx, log, "append");
    await tx.exec("DELETE FROM projector_versions WHERE projector = 'inbox'", []);
  });
  for (const [i, left] of [DUE_PAGE + 1, 1, 0].entries()) {
    const now = made(instant(deadline + i + 1));
    expect(await world.inTransaction((_, tx) => readUnread(tx, { position: WORKER, generation: 1, now }))).toEqual({
      kind: "none",
    });
    await alarm(now);
    expect(await marks()).toHaveLength(left);
    expect(await returns()).toHaveLength(count - left);
  }
  expect(new Set((await returns()).map((event) => event.stream.id)).size).toBe(count);
});

// Run the competing call after the read commits, before the reader
// resumes. Both sides see the real stored streams and indexes.
function afterFirst(storage: Storage, between: () => Promise<void>): Storage {
  let first = true;
  return {
    async transaction(work) {
      const value = await storage.transaction(work);
      if (first) {
        first = false;
        await between();
      }
      return value;
    },
  };
}

it("rechecks expiry when a receipt at the deadline commits after discovery", async () => {
  await limited();
  await receive(deadline);
  await world.unopened(async (core, host) => {
    const storage = afterFirst(host.storage, async () => {
      expect(await core.ackReceipt(host, { command: receipt, context: sendingAt(deadline) })).toMatchObject({
        ok: true,
      });
    });
    await expireCollection(
      { storage, notify: host.notify },
      { delivery: request.delivery, context: sendingAt(deadline + 1, "expire") },
    );
  });
  expect((await world.loadDelivery(request.delivery)).model.state.status).toBe("receipt_acked");
  expect(await returns()).toEqual([]);
  expect(await marks()).toEqual([]);
});

it("moves an early mark at equality to the very next millisecond", async () => {
  await limited();
  await world.exec("UPDATE due SET due_at = ? WHERE kind = 'collection'", [deadline]);
  await alarm(deadline);
  expect(await marks()).toEqual([{ stream_id: "one", due_at: deadline + 1 }]);
  expect(await returns()).toEqual([]);
  await alarm(deadline + 1);
  expect(await returns()).toHaveLength(1);
  expect(await marks()).toEqual([]);
});

it("keeps a collected position notice visible to a successor after the deadline", async () => {
  await limited();
  await receive(deadline);
  expect(await world.ackReceipt(receipt, sendingAt(deadline))).toMatchObject({ ok: true });
  await world.given(bound(WORKER, 2));
  const read = await world.receive(
    { topology: BUILD, caller: { ...caller, generation: 2 }, after: 0, returns: "given" },
    sendingAt(deadline + 1, "next"),
  );
  expect(read).toMatchObject({ ok: true, value: { notices: [{ delivery: "one" }] } });
  expect(await returns()).toEqual([]);
});

it("reports no more waiting mail when the only overflow is overdue", async () => {
  for (let i = 0; i < 17; i++) await limited(`waiting-${i}`);
  const mail = await world.unopened((_, host) =>
    handOverWaiting(host, {
      request: { topology: BUILD, caller },
      context: sendingAt(deadline + 1, "report"),
      returns: "given",
    }),
  );
  expect(mail).toMatchObject({ notices: [], more: false });
  expect(await returns()).toHaveLength(16);
  expect(await marks()).toHaveLength(1);
});

it("refuses the stored body when expiry commits after the fetch checks handover", async () => {
  await limited();
  const { payload, occurredAt } = creation("one", deadline, false);
  await world.inTransaction((_, tx) =>
    storeMessageBody(tx, { message: payload.message, body: "A real body.", recordedAt: occurredAt }),
  );
  await receive(deadline);
  expect(await world.fetch(request, sendingAt(deadline))).toMatchObject({ ok: true, value: { body: "A real body." } });
  const fetched = await world.unopened((core, host) => {
    const storage = afterFirst(host.storage, () =>
      expireCollection(host, { delivery: request.delivery, context: sendingAt(deadline + 1, "expire") }),
    );
    return core.fetchMessage({ storage }, { request, context: sendingAt(deadline) });
  });
  expect(fetched).toEqual(expired);
  expect(await returns()).toHaveLength(1);
});

it("rejects a creation whose deadline precedes it during live append", async () => {
  const before = await world.log();
  const event = creation("one", deadline, false);
  await expect(limited("one", event.occurredAt - 1)).rejects.toThrow(/collectBy precedes creation/);
  expect(await world.log()).toEqual(before);
  expect(await world.query("SELECT * FROM inbox")).toEqual([]);
  expect(await marks()).toEqual([]);
});
