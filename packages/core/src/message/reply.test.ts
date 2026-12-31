import { afterEach, beforeEach, expect, it } from "vitest";
import {
  BUILD,
  bound,
  created,
  LEAD,
  type MessageWorld,
  messageWorld,
  PROD,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import type { Storage } from "../storage/storage.ts";
import type { ReplyMessage } from "./reply.ts";

let world: MessageWorld;
const worker = { kind: "position", position: WORKER, generation: 1 } as const;
const lead = { kind: "position", position: LEAD, generation: 1 } as const;
const source = made(deliveryId("id-2"));
const target = { kind: "session", position: LEAD, generation: 1 } as const;
const reply: ReplyMessage = {
  commandId: command("reply"),
  sender: worker,
  topology: BUILD,
  source,
  to: target,
  kind: "inform",
  body: "The change passed.",
};
const mail = { caller: worker, topology: BUILD, delivery: source } as const;

beforeEach(async () => {
  world = messageWorld();
  await world.given(
    teamApplied(),
    created(LEAD, "lead"),
    created(WORKER, "worker"),
    firstOwnerBound("owner"),
    bound(LEAD, 1),
    bound(WORKER, 1),
  );
  const sent = await world.send(
    {
      commandId: command("source"),
      topology: BUILD,
      sender: lead,
      to: { kind: "session", position: WORKER, generation: 1 },
      kind: "direct",
      body: "What changed?",
    },
    sendingAt(5000),
  );
  expect(sent).toMatchObject({ ok: true, value: { deliveries: [source] } });
});
afterEach(() => world.dispose());

function answer(change: Partial<ReplyMessage> = {}, prefix = "out") {
  return world.unopened((core, host) =>
    core.replyMessage(host, { command: { ...reply, ...change }, context: sendingAt(8000, prefix) }),
  );
}

function failAfter(storage: Storage, event: string): Storage {
  return {
    transaction: (work) =>
      storage.transaction((tx) =>
        work({
          query: (sql, params) => tx.query(sql, params),
          async exec(sql, params) {
            await tx.exec(sql, params);
            if (sql.startsWith("INSERT INTO events ") && params.includes(event)) throw new Error(`after ${event}`);
          },
        }),
      ),
  };
}

async function interrupted(event: string) {
  const before = await world.everyValue();
  await expect(
    world.unopened((core, host) =>
      core.replyMessage(
        { ...host, storage: failAfter(host.storage, event) },
        { command: reply, context: sendingAt(8000, "out") },
      ),
    ),
  ).rejects.toThrow(`after ${event}`);
  expect(await world.everyValue()).toEqual(before);
  expect(world.notices()).toEqual([WORKER]);
}

it.each(["MessageStored", "DeliveryCreated", "DeliveryHandedOver", "ReceiptAcked"])(
  "rolls back every table after %s",
  async (event) => {
    await interrupted(event);
    expect(await answer()).toMatchObject({ ok: true });
  },
);

it("notifies only the exact sending session's position and replays the one reply after a lost answer", async () => {
  await expect(
    world.unopened((core, host) =>
      core.replyMessage(
        {
          ...host,
          notify: {
            async mailWaiting() {
              throw new Error("lost answer");
            },
          },
        },
        { command: reply, context: sendingAt(8000, "out") },
      ),
    ),
  ).rejects.toThrow("lost answer");
  const log = await world.log();
  expect(log.slice(-4)).toMatchObject([
    { type: "MessageStored", stream: { id: "out-1" }, payload: { to: target } },
    { type: "DeliveryCreated", stream: { id: "out-2" }, payload: { recipient: target } },
    { type: "DeliveryHandedOver", stream: { id: source }, payload: { route: "reply" } },
    { type: "ReceiptAcked", stream: { id: source } },
  ]);
  expect(await world.query("SELECT request_fingerprint FROM command_outcomes WHERE command_id = ?", ["reply"])).toEqual(
    [{ request_fingerprint: "1c11bf116be2e1b20170b12a9cc5e22cb02c07273909bc01de138e640f1b9144" }],
  );
  const before = await world.everyValue();
  expect(await answer({}, "retry")).toEqual({ ok: true, value: { message: "out-1", deliveries: ["out-2"] } });
  expect(world.notices()).toEqual([WORKER, LEAD]);
  expect(await world.everyValue()).toEqual(before);
  for (const change of [
    { source: made(deliveryId("other")) },
    { to: { ...target, generation: 2 } },
    { body: "changed" },
  ]) {
    expect(await answer(change)).toEqual({ ok: false, error: { code: "send_request_changed" } });
  }
  await world.given(bound(WORKER, 2));
  expect(await answer({ sender: { ...worker, generation: 2 } })).toEqual({
    ok: false,
    error: { code: "delivery_unknown" },
  });
});

it.each(["handed", "received", "processed"])(
  "leaves the %s source intact across a failed reply and adds only missing facts",
  async (state) => {
    expect((await world.fetch(mail, sendingAt(6000, "fetch"))).ok).toBe(true);
    if (state !== "handed")
      expect((await world.ackReceipt({ ...mail, commandId: command("received") }, sendingAt(6500))).ok).toBe(true);
    if (state === "processed")
      expect((await world.ackProcessing({ ...mail, commandId: command("processed") }, sendingAt(7000))).ok).toBe(true);
    const before = await world.log();
    await interrupted("DeliveryCreated");
    expect((await answer()).ok).toBe(true);
    const after = await world.log();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((e) => e.type)).toEqual([
      "MessageStored",
      "DeliveryCreated",
      ...(state === "handed" ? ["ReceiptAcked"] : []),
    ]);
  },
);

it("checks entitlement, the reviewed address and authority before any append", async () => {
  const before = await world.log();
  const cases: readonly [Partial<ReplyMessage>, string][] = [
    [{ sender: lead }, "delivery_unknown"],
    [{ topology: PROD }, "mailbox_unknown"],
    [{ to: { ...target, position: WORKER } }, "reply_target_mismatch"],
    [{ to: { ...target, generation: 2 } }, "reply_target_mismatch"],
    [{ to: { kind: "person" } }, "reply_target_mismatch"],
    [{ kind: "direct" }, "send_not_authorised"],
    [{ reference: "invalid" }, "message_reference_invalid"],
  ];
  for (const [i, [change, code]] of cases.entries()) {
    const commandId = command(`refuse-${i}`);
    expect(await answer({ ...change, commandId })).toMatchObject({ ok: false, error: { code } });
    expect(await answer({ ...change, commandId, source: made(deliveryId("other")) })).toEqual({
      ok: false,
      error: { code: "send_request_changed" },
    });
  }
  expect(await world.log()).toEqual(before);
  expect(await world.bodies()).toHaveLength(1);
});

it("never redirects to a successor when the recorded sender is stale", async () => {
  await world.given(bound(LEAD, 2));
  const before = await world.log();
  expect(await answer()).toEqual({ ok: false, error: { code: "message_recipient_session_not_current" } });
  expect(await world.log()).toEqual(before);
});

it("requires the source topology even for a person who holds both roles", async () => {
  await world.given(firstOwnerBound("owner", "prod"));
  const sent = await world.send(
    {
      commandId: command("to-owner"),
      topology: BUILD,
      sender: lead,
      to: { kind: "person_role", role: "owner" },
      kind: "inform",
      body: "Ready.",
    },
    sendingAt(6000, "person"),
  );
  expect(sent).toMatchObject({ ok: true, value: { deliveries: ["person-2"] } });
  const person = { sender: { kind: "person", person: "owner" }, source: made(deliveryId("person-2")) } as const;
  const before = await world.log();
  expect(await answer({ ...person, topology: PROD, commandId: command("wrong-topology") })).toEqual({
    ok: false,
    error: { code: "delivery_unknown" },
  });
  expect(await world.log()).toEqual(before);
  expect(await answer(person)).toEqual({ ok: true, value: { message: "out-1", deliveries: ["out-2"] } });
  expect((await world.log()).slice(-2)).toMatchObject([
    { type: "DeliveryHandedOver", payload: { route: "reply" } },
    { type: "ReceiptAcked", assertedBy: { kind: "person" } },
  ]);
});
