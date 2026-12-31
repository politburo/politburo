import { afterEach, beforeEach, expect, it } from "vitest";
import {
  BUILD,
  bound,
  created,
  delivery,
  LEAD,
  type MessageWorld,
  messageWorld,
  PROD,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import type { ChooseDelivery } from "../index.ts";
import type { RoleUnbound } from "../role-bindings/role-bindings.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";

const viewer = { kind: "person", person: "viewer" } as const;
const choice: ChooseDelivery = {
  caller: viewer,
  commandId: command("choose"),
  topology: BUILD,
  expectedTopology: BUILD,
  delivery: delivery("id-2"),
  route: "choose",
};
const success = { ok: true, value: undefined };
const unknown = { ok: false, error: { code: "delivery_unknown" } };
const denied = { ok: false, error: { code: "mailbox_unknown" } };
const changed = { ok: false, error: { code: "choose_request_changed" } };
let world: MessageWorld;

async function send(prefix: string) {
  const sent = await world.send(
    {
      commandId: command(`send-${prefix}`),
      topology: BUILD,
      sender: { kind: "position", position: LEAD, generation: 1 },
      to: { kind: "person_role", role: "owner" },
      kind: "inform",
      body: "Please review.",
    },
    sendingAt(5000, prefix),
  );
  expect(sent.ok).toBe(true);
}

beforeEach(async () => {
  world = messageWorld();
  await world.given(
    teamApplied(),
    created(LEAD, "lead"),
    created(WORKER, "worker"),
    firstOwnerBound(viewer.person),
    bound(LEAD, 1),
    bound(WORKER, 1),
  );
  await send("id");
});
afterEach(() => world.dispose());

function choose(overrides: Partial<ChooseDelivery> = {}) {
  return world.unopened(async (core, host) => {
    const context = sendingAt(7000);
    await core.openWorkspace(host.storage, { at: context.now });
    return core.chooseDelivery(host, { command: { ...choice, ...overrides }, context });
  });
}

async function facts() {
  return (await world.log()).filter(
    ({ type }) => type === "DeliveryHandedOver" || type === "ReceiptAcked" || type === "ProcessingAcked",
  );
}

it.each(["choose", "mark_received"] as const)(
  "records just the selected copy by %s and retries a lost answer",
  async (route) => {
    await send("later");
    expect(await choose({ route })).toEqual(success);
    const after = await world.outcomes();
    expect(await choose({ route })).toEqual(success);
    expect(await world.outcomes()).toEqual(after);
    expect(await facts()).toMatchObject([
      {
        type: "DeliveryHandedOver",
        v: 2,
        payload: { route },
        commandId: "choose",
        stream: { id: choice.delivery },
        assertedBy: { kind: "control_plane" },
      },
      {
        type: "ReceiptAcked",
        commandId: "choose",
        stream: { id: choice.delivery },
        assertedBy: { kind: "person", id: viewer.person },
      },
    ]);
    expect((await world.inbox(viewer)).entries.map((entry) => entry.state)).toEqual(["receipt_acked", "created"]);
  },
);

it("uses an earlier handover, then reopens received and processed mail without more events", async () => {
  expect((await world.fetch(choice, sendingAt(6000, "fetch"))).ok).toBe(true);
  expect(await choose()).toEqual(success);
  expect(await choose({ commandId: command("reopen") })).toEqual(success);
  expect(await world.ackProcessing({ ...choice, commandId: command("done") }, sendingAt(8000))).toEqual(success);
  expect(await choose({ commandId: command("again") })).toEqual(success);
  expect((await facts()).map((e) => e.type)).toEqual(["DeliveryHandedOver", "ReceiptAcked", "ProcessingAcked"]);
  expect((await world.inbox(viewer)).entries[0]?.state).toBe("done");
});

it("refuses another recipient, an absent delivery and the wrong topology even with a role there", async () => {
  expect(await choose({ commandId: command("unauthorised"), topology: PROD })).toEqual(denied);
  await world.given(firstOwnerBound("other"), firstOwnerBound(viewer.person, PROD));
  expect(await choose({ caller: { kind: "person", person: "other" } })).toEqual(unknown);
  expect(await choose({ commandId: command("absent"), delivery: delivery("missing") })).toEqual(unknown);
  expect(await choose({ commandId: command("wrong"), expectedTopology: PROD })).toEqual(unknown);
  expect(await facts()).toEqual([]);
  expect(await choose({ commandId: command("mine") })).toEqual(success);
  expect(await choose({ commandId: command("wrong-again"), expectedTopology: PROD })).toEqual(unknown);
  expect(await choose({ commandId: command("theirs"), caller: { kind: "person", person: "other" } })).toEqual(unknown);
});

function removed(topology: ChooseDelivery["topology"]): RoleUnbound {
  return {
    type: "RoleUnbound",
    v: 1,
    stream: { kind: "role-bindings", id: topology },
    assertedBy: { kind: "person", id: "other" },
    occurredAt: made(instant(6000)),
    commandId: command(`remove-${topology}`),
    payload: { person: viewer.person, role: "owner", unboundBy: { kind: "person", id: "other" } },
  };
}

it("receives and reopens mail from a lost topology through a remaining role", async () => {
  await world.given(firstOwnerBound(viewer.person, PROD), firstOwnerBound("other"), removed(BUILD));
  expect(await choose()).toEqual(denied);
  const elsewhere = { commandId: command("elsewhere"), topology: PROD };
  expect(await choose({ ...elsewhere, commandId: command("wrong"), expectedTopology: PROD })).toEqual(unknown);
  expect(await facts()).toEqual([]);
  expect(await choose(elsewhere)).toEqual(success);
  expect(await choose(elsewhere)).toEqual(success);
  expect(await choose({ ...elsewhere, commandId: command("reopen") })).toEqual(success);
  expect((await facts()).map((e) => e.type)).toEqual(["DeliveryHandedOver", "ReceiptAcked"]);
  await world.given(firstOwnerBound("other", PROD), removed(PROD));
  expect(await choose(elsewhere)).toEqual(denied);
  expect(await choose({ ...elsewhere, commandId: command("fresh") })).toEqual(denied);
  expect(await facts()).toHaveLength(2);
});

it("checks roles again on retry, preserving success and refusal across removal and restoration", async () => {
  expect(await choose()).toEqual(success);
  await world.given(firstOwnerBound("other"), removed(BUILD));
  expect(await choose()).toEqual(denied);
  const refused = { commandId: command("refused") };
  expect(await choose(refused)).toEqual(denied);
  expect(await choose({ commandId: command("hidden"), delivery: delivery("absent") })).toEqual(denied);
  await world.given(firstOwnerBound(viewer.person));
  expect(await choose()).toEqual(success);
  expect(await choose(refused)).toEqual(denied);
  expect(await facts()).toHaveLength(2);
});

it("binds even a no-event outcome and a refusal to the exact request", async () => {
  expect(await choose()).toEqual(success);
  const reopen = { commandId: command("reopen") };
  expect(await choose(reopen)).toEqual(success);
  const missing = { commandId: command("absent"), delivery: delivery("unverified-delivery-text") };
  expect(await choose(missing)).toEqual(unknown);
  expect((await world.everyValue()).join(" ")).not.toContain(missing.delivery);
  for (const original of [choice, reopen, missing]) {
    expect(await choose({ ...original, route: "mark_received" })).toEqual(changed);
    expect(await choose({ ...original, topology: PROD })).toEqual(changed);
    expect(await choose({ ...original, expectedTopology: PROD })).toEqual(changed);
    expect(await choose({ ...original, caller: { kind: "person", person: "other" } })).toEqual(changed);
    expect(await choose({ ...original, delivery: delivery("different") })).toEqual(changed);
  }
  expect(await facts()).toHaveLength(2);
});

it("rolls back handover and outcome if receipt cannot be appended", async () => {
  const before = await world.outcomes();
  await world.exec(
    "CREATE TRIGGER refuse_receipt BEFORE INSERT ON events WHEN NEW.type = 'ReceiptAcked' BEGIN SELECT RAISE(ABORT, 'receipt failed'); END",
  );
  await expect(choose()).rejects.toThrow("receipt failed");
  expect(await facts()).toEqual([]);
  expect(await world.outcomes()).toEqual(before);
  await world.exec("DROP TRIGGER refuse_receipt");
  expect(await choose()).toEqual(success);
});

// Interleave at the transaction boundary. The harness uses one SQLite file
// and two simultaneous connections would test a database lock instead.
it("another tab can mark the same copy received just before the choice commits", async () => {
  await world.given(firstOwnerBound(viewer.person, PROD));
  await world.unopened(async (core, host) => {
    const context = sendingAt(8000);
    await core.openWorkspace(host.storage, { at: context.now });
    let transactions = 0;
    const storage: Storage = {
      async transaction(work) {
        transactions++;
        if (transactions === 1) {
          const other: ChooseDelivery = {
            ...choice,
            topology: PROD,
            commandId: command("other-tab"),
            route: "mark_received",
          };
          expect(await core.chooseDelivery(host, { command: other, context: sendingAt(7000) })).toEqual(success);
        }
        return host.storage.transaction(work);
      },
    };
    expect(await core.chooseDelivery({ storage }, { command: choice, context })).toEqual(success);
    expect(transactions).toBe(1);
  });
  expect(await choose()).toEqual(success);
  expect(await facts()).toMatchObject([
    { type: "DeliveryHandedOver", commandId: "other-tab", payload: { route: "mark_received" } },
    { type: "ReceiptAcked", commandId: "other-tab" },
  ]);
});

it("refuses a role lost just before the receipt transaction even with access through another", async () => {
  await world.given(firstOwnerBound(viewer.person, PROD), firstOwnerBound("other"));
  await world.unopened(async (core, host) => {
    const context = sendingAt(7000);
    await core.openWorkspace(host.storage, { at: context.now });
    let transactions = 0;
    const storage: Storage = {
      async transaction(work) {
        if (++transactions === 1) await world.given(removed(BUILD));
        return host.storage.transaction(work);
      },
    };
    expect(await core.chooseDelivery({ storage }, { command: choice, context })).toEqual(denied);
    expect(transactions).toBe(1);
  });
  expect(await facts()).toEqual([]);
  expect(await choose({ commandId: command("fresh"), topology: PROD })).toEqual(success);
});
