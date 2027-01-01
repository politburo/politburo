import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeNotify } from "../../test-support/fake-notify.ts";
import {
  BUILD,
  bound,
  created,
  ELSEWHERE,
  LEAD,
  type MessageWorld,
  messageWorld,
  PROD,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { olderMigrations } from "../../test-support/older-migrations.ts";
import { command, firstOwnerBound, made, topologyWorld } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { MESSAGE_BODY_MAX_BYTES } from "../message-body/message-body.ts";
import { messageId } from "../message-id/message-id.ts";
import { MESSAGE_REFERENCE_MAX_LENGTH } from "../message-reference/message-reference.ts";
import { positionId } from "../position-id/position-id.ts";
import type { RoleBound } from "../role-bindings/role-bindings.ts";
import { duration, instant } from "../time/time.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import type { SendMessage } from "./message.ts";
import { checkPeople } from "./people.ts";

// Given a topology, its positions and its owners, when SendMessage, then the
// message, its deliveries, its body, the notices, or a refusal that stores
// nothing.

let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld();
  await world.given(
    teamApplied(),
    created(LEAD, "lead"),
    created(WORKER, "worker"),
    firstOwnerBound("ada"),
    bound(LEAD, 1),
    teamApplied("prod", { lead: ELSEWHERE, worker: "position-8" }),
    created(ELSEWHERE, "lead", "prod"),
    firstOwnerBound("grace", "prod"),
    bound(ELSEWHERE, 1),
  );
});
afterEach(() => world.dispose());

/** How many events the world is given before each test. */
const GIVEN = 9;
const BODY = "Ship the release notes by noon, then tell me what is left.";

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

const LEAD_DIRECTS = {
  actedAs: "position",
  topology: "build",
  topologyVersion: 1,
  membership: { role: "lead", team: "payments" },
  grantKind: "direct",
};

/** What a refused send leaves: nothing but its outcome. */
async function expectNothingStored(): Promise<void> {
  expect(await world.log()).toHaveLength(GIVEN);
  expect(await world.bodies()).toEqual([]);
  expect(world.notices()).toEqual([]);
}

describe("a send from a position to a position it may reach", () => {
  it("stores one MessageStored on the message's stream, with the stamp the check gave", async () => {
    await world.send(send(), sendingAt(5_000));

    const [stored] = (await world.log()).slice(GIVEN);
    expect(stored).toEqual({
      type: "MessageStored",
      v: 4,
      stream: { kind: "message", id: "id-1" },
      streamVersion: 1,
      sequence: GIVEN + 1,
      assertedBy: { kind: "control_plane" },
      occurredAt: 5_000,
      recordedAt: 5_000,
      commandId: "send",
      payload: {
        sender: { kind: "position", position: LEAD, generation: 1 },
        to: { kind: "position", position: WORKER },
        kind: "direct",
        stamp: LEAD_DIRECTS,
        bodyBytes: BODY.length,
        deliveries: [{ delivery: "id-2", recipient: { kind: "position", position: WORKER } }],
      },
    });
  });

  it("stores one DeliveryCreated on the delivery's stream after it, in the same command, with the same stamp", async () => {
    await world.send(send(), sendingAt(5_000));

    const events = (await world.log()).slice(GIVEN);
    expect(events.map((event) => event.type)).toEqual(["MessageStored", "DeliveryCreated"]);
    expect(events[1]).toEqual({
      type: "DeliveryCreated",
      v: 4,
      stream: { kind: "delivery", id: "id-2" },
      streamVersion: 1,
      sequence: GIVEN + 2,
      assertedBy: { kind: "control_plane" },
      occurredAt: 5_000,
      recordedAt: 5_000,
      commandId: "send",
      payload: {
        message: "id-1",
        recipient: { kind: "position", position: WORKER },
        sender: { kind: "position", position: LEAD, generation: 1 },
        kind: "direct",
        stamp: LEAD_DIRECTS,
        bodyBytes: BODY.length,
      },
    });
    expect(await world.outcomes()).toContainEqual({
      command_id: "send",
      command_name: "SendMessage",
      outcome: JSON.stringify({ kind: "events", first: GIVEN + 1, last: GIVEN + 2 }),
    });
  });

  it("returns the message's id and its delivery's", async () => {
    const result = await world.send(send(), sendingAt(5_000));

    expect(result).toEqual({
      ok: true,
      value: { message: "id-1", deliveries: ["id-2"] },
    });
  });

  it("leaves the message stored and the delivery created, as loaded", async () => {
    await world.send(send(), sendingAt(5_000));

    const message = await world.loadMessage(made(messageId("id-1")));
    expect(message.model.state).toMatchObject({ status: "stored", stamp: LEAD_DIRECTS });
    expect(message.version).toBe(1);
    const delivery = await world.loadDelivery(made(deliveryId("id-2")));
    expect(delivery.model.state).toEqual({
      status: "created",
      message: "id-1",
      recipient: { kind: "position", position: WORKER },
      sender: { kind: "position", position: LEAD, generation: 1 },
      kind: "direct",
      stamp: LEAD_DIRECTS,
      bodyBytes: BODY.length,
    });
  });

  it("reaches a position that has no session: its mail waits", async () => {
    // The worker was created and never bound.
    const result = await world.send(send(), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });

  it("records only what the event's schema holds, whatever else the command's parties carry", async () => {
    await world.send(
      send({
        sender: { kind: "position", position: LEAD, generation: 1, ...{ name: "lead" } },
        to: { kind: "position", position: WORKER, ...{ note: "x" } },
      }),
      sendingAt(5_000),
    );

    const [stored] = (await world.log()).slice(GIVEN);
    expect(stored?.payload).toMatchObject({
      sender: { kind: "position", position: LEAD, generation: 1 },
      to: { kind: "position", position: WORKER },
    });
    expect(Object.keys(Object(stored?.payload.sender))).toEqual(["kind", "position", "generation"]);
    expect(Object.keys(Object(stored?.payload.to))).toEqual(["kind", "position"]);
  });

  it("allows an inform from the worker to the lead under the worker's message grant", async () => {
    await world.given(bound(WORKER, 1));

    const result = await world.send(
      send({
        sender: { kind: "position", position: WORKER, generation: 1 },
        to: { kind: "position", position: LEAD },
        kind: "inform",
      }),
      sendingAt(5_000),
    );

    expect(result.ok).toBe(true);
    const [stored] = (await world.log()).slice(GIVEN + 1);
    expect(stored?.payload.stamp).toEqual({
      actedAs: "position",
      topology: "build",
      topologyVersion: 1,
      membership: { role: "worker", team: "payments" },
      grantKind: "message",
    });
  });
});

describe("the body of a message", () => {
  it("is stored in its own table, keyed by the message's id, in the send's transaction", async () => {
    await world.send(send(), sendingAt(5_000));

    expect(await world.bodies()).toEqual([{ message_id: "id-1", body: BODY, recorded_at: 5_000 }]);
    expect(await world.body(made(messageId("id-1")))).toBe(BODY);
  });

  it("is in no event, no outcome and no other table: only its size in bytes is in the log", async () => {
    await world.send(send(), sendingAt(5_000));

    const values = await world.everyValue();
    // The search can find what it looks for: the message's id is stored, in the log and the bodies table.
    expect(values.some((value) => typeof value === "string" && value.includes('"id-1"'))).toBe(true);
    for (const part of [BODY, BODY.slice(0, 12), BODY.slice(-12), "release notes"]) {
      // Once, in the bodies table's one row, and nowhere else.
      expect(values.filter((value) => typeof value === "string" && value.includes(part))).toEqual([BODY]);
    }
  });

  it("is counted in bytes of UTF-8, not characters", async () => {
    await world.send(send({ body: "é€😀" }), sendingAt(5_000));

    const [stored] = (await world.log()).slice(GIVEN);
    expect(stored?.payload.bodyBytes).toBe(2 + 3 + 4);
  });

  it("may be 64 KiB of UTF-8, and is refused one byte past it", async () => {
    // Two bytes a character, so a count of characters would allow twice as much.
    const atBound = "é".repeat(MESSAGE_BODY_MAX_BYTES / 2);
    expect(MESSAGE_BODY_MAX_BYTES).toBe(65_536);

    const allowed = await world.send(send({ body: atBound }), sendingAt(5_000));
    const refused = await world.send(
      send({ commandId: command("past"), body: `${atBound}a` }),
      sendingAt(6_000, "past"),
    );

    expect(allowed.ok).toBe(true);
    expect(refused).toEqual({ ok: false, error: { code: "message_body_too_large" } });
    expect(await world.bodies()).toHaveLength(1);
  });

  it("may be one byte, and is refused at none, before anything is stored", async () => {
    const allowed = await world.send(send({ body: "a" }), sendingAt(5_000));
    const refused = await world.send(send({ commandId: command("empty"), body: "" }), sendingAt(6_000, "empty"));

    expect(allowed.ok).toBe(true);
    expect(refused).toEqual({ ok: false, error: { code: "message_body_empty" } });
    expect(await world.log()).toHaveLength(GIVEN + 2);
    expect(await world.bodies()).toEqual([{ message_id: "id-1", body: "a", recorded_at: 5_000 }]);
  });

  it("stays refused when empty on a retry, from the stored refusal", async () => {
    const first = await world.send(send({ body: "" }), sendingAt(5_000));

    const again = await world.send(send({ body: "" }), sendingAt(6_000, "retry"));

    expect(first).toEqual({ ok: false, error: { code: "message_body_empty" } });
    expect(again).toEqual(first);
    await expectNothingStored();
  });

  it("is stored as given when it is whitespace alone", async () => {
    const body = " \n\t ";

    const result = await world.send(send({ body }), sendingAt(5_000));

    expect(result.ok).toBe(true);
    expect(await world.body(made(messageId("id-1")))).toBe(body);
  });

  it("is refused when it is not well-formed text, which has no UTF-8", async () => {
    const result = await world.send(send({ body: "half \uD800 a pair" }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_body_invalid" } });
    await expectNothingStored();
  });
});

describe("the reference of a message", () => {
  const BASE = "https://example.com/";

  it("is recorded on the message and the delivery as it is given", async () => {
    const reference = "https://example.com/issues/42?view=full#top";
    await world.send(send({ reference }), sendingAt(5_000));

    const events = (await world.log()).slice(GIVEN);
    expect(events.map((event) => event.payload.reference)).toEqual([reference, reference]);
  });

  it("is absent from both events when the send gives none", async () => {
    await world.send(send(), sendingAt(5_000));

    const events = (await world.log()).slice(GIVEN);
    expect(events.map((event) => Object.hasOwn(event.payload, "reference"))).toEqual([false, false]);
  });

  it("may be 2,048 characters, and is refused one past it", async () => {
    const atBound = BASE + "a".repeat(MESSAGE_REFERENCE_MAX_LENGTH - BASE.length);
    expect(atBound).toHaveLength(2_048);

    const allowed = await world.send(send({ reference: atBound }), sendingAt(5_000));
    const refused = await world.send(
      send({ commandId: command("past"), reference: `${atBound}a` }),
      sendingAt(6_000, "past"),
    );

    expect(allowed.ok).toBe(true);
    expect(refused).toEqual({ ok: false, error: { code: "message_reference_invalid" } });
  });

  it.each([
    ["no scheme", "example.com/issues/42"],
    ["a space", "https://example.com/issues 42"],
    ["a bare percent", "https://example.com/100%"],
    ["text outside ASCII", "https://example.com/é"],
    ["nothing", ""],
    ["a second fragment", "https://example.com/issues/42#top#bottom"],
    ["a bracket in the query", "https://example.com/issues?id=[42]"],
    ["a bracket in the path", "https://example.com/issues/[42]"],
    ["a bracket in a host that is not an IP literal", "https://exa[mple.com/issues"],
    ["text after an IP literal host", "https://[::1]evil/x"],
    ["a port that is not digits", "https://[::1]:abc"],
    ["a named host's port that is not digits", "https://example.com:8080abc"],
  ])("is refused when it is not a URI: %s", async (_case, reference) => {
    const result = await world.send(send({ reference }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_reference_invalid" } });
    await expectNothingStored();
  });

  it.each([
    ["an IP literal host", "https://[2001:db8::1]:8080/issues/42"],
    ["a user and a port", "ssh://git@example.com:22/repo.git"],
    ["a user before an IP literal host", "ssh://git@[2001:db8::1]/repo.git"],
    ["a zone in an IP literal host", "http://[fe80::1%25eth0]/x"],
    ["no path after the authority", "https://example.com"],
    ["an empty authority", "file:///tmp/notes"],
    ["a path of one slash", "about:/"],
    ["a path from the root with no authority", "about:/blank"],
    ["a path of several segments with no authority", "urn:example:a/b"],
    ["a slash and a question mark in the query", "https://example.com/?next=/a?b"],
    ["a slash and a question mark in the fragment", "https://example.com/#/a?b"],
    ["an escape", "https://example.com/a%20b"],
  ])("is accepted with %s", async (_case, reference) => {
    const result = await world.send(send({ reference }), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });

  it("may be any scheme's URI, as an opaque reference", async () => {
    const result = await world.send(send({ reference: "urn:isbn:0451450523" }), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });
});

describe("the notice after a send", () => {
  it("tells the host's notify that the position addressed has mail, after the send commits", async () => {
    await world.send(send(), sendingAt(5_000));

    expect(world.notices()).toEqual([WORKER]);
  });

  it("is not given for a refused send", async () => {
    await world.send(
      send({ kind: "direct", sender: { kind: "position", position: LEAD, generation: 2 } }),
      sendingAt(5_000),
    );

    expect(world.notices()).toEqual([]);
  });

  it("comes after the commit: a notify that throws leaves the send stored, and a retry returns it and notifies again", async () => {
    // A host whose notify fails once, against its contract, which is to resolve.
    let failures = 1;
    class FailingOnce extends FakeNotify {
      override mailWaiting(position: string): Promise<void> {
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new Error("The notice could not be sent"));
        }
        return super.mailWaiting(position);
      }
    }
    const failing = messageWorld({ notify: new FailingOnce() });
    try {
      await failing.given(teamApplied(), created(LEAD, "lead"), created(WORKER, "worker"), bound(LEAD, 1));

      await expect(failing.send(send(), sendingAt(5_000))).rejects.toThrow(/The notice could not be sent/);
      const again = await failing.send(send(), sendingAt(6_000, "retry"));

      expect(again).toEqual({ ok: true, value: { message: "id-1", deliveries: ["id-2"] } });
      expect(await failing.bodies()).toHaveLength(1);
      expect(failing.notices()).toEqual([WORKER]);
    } finally {
      failing.dispose();
    }
  });

  it("is never given for a person's mailbox", async () => {
    const result = await world.send(
      send({ kind: "inform", to: { kind: "person_role", role: "owner" } }),
      sendingAt(5_000),
    );

    expect(result.ok).toBe(true);
    expect(world.notices()).toEqual([]);
  });
});

describe("a refused send", () => {
  it("is send_not_authorised for a direct without the grant, and stores nothing but its outcome", async () => {
    await world.given(bound(WORKER, 1));
    const refused = send({
      sender: { kind: "position", position: WORKER, generation: 1 },
      to: { kind: "position", position: LEAD },
    });

    const result = await world.send(refused, sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "send_not_authorised", grantKind: "direct" } });
    expect(await world.log()).toHaveLength(GIVEN + 1);
    expect(await world.bodies()).toEqual([]);
    expect(world.notices()).toEqual([]);
    expect(await world.outcomes()).toEqual([
      {
        command_id: "send",
        command_name: "SendMessage",
        outcome: JSON.stringify({
          kind: "error",
          error: {
            code: "send_not_authorised",
            grantKind: "direct",
            sender: { kind: "position", position: WORKER, generation: 1 },
          },
        }),
      },
    ]);
  });

  it("is message_sender_not_current for a generation the position's binding has moved past", async () => {
    await world.given(bound(LEAD, 2));

    const result = await world.send(send(), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_sender_not_current" } });
    expect(await world.log()).toHaveLength(GIVEN + 1);
    expect(await world.bodies()).toEqual([]);
  });

  it("is message_sender_not_current for a generation not yet bound, and for a position never bound", async () => {
    const ahead = await world.send(
      send({ sender: { kind: "position", position: LEAD, generation: 2 } }),
      sendingAt(5_000),
    );
    const unbound = await world.send(
      send({
        commandId: command("unbound"),
        sender: { kind: "position", position: WORKER, generation: 1 },
        to: { kind: "position", position: LEAD },
        kind: "inform",
      }),
      sendingAt(6_000),
    );

    expect([ahead, unbound]).toEqual([
      { ok: false, error: { code: "message_sender_not_current" } },
      { ok: false, error: { code: "message_sender_not_current" } },
    ]);
    await expectNothingStored();
  });

  it("is message_sender_unknown for a sender of another topology than the send names, and one never created", async () => {
    const elsewhere = await world.send(
      send({ sender: { kind: "position", position: ELSEWHERE, generation: 1 } }),
      sendingAt(5_000),
    );
    const never = await world.send(
      send({
        commandId: command("never"),
        sender: { kind: "position", position: made(positionId("position-7")), generation: 1 },
      }),
      sendingAt(6_000),
    );

    expect([elsewhere, never]).toEqual([
      { ok: false, error: { code: "message_sender_unknown" } },
      { ok: false, error: { code: "message_sender_unknown" } },
    ]);
    await expectNothingStored();
  });

  it("is message_recipient_unknown for a recipient never created and one of another topology, alike", async () => {
    const never = await world.send(
      send({ to: { kind: "position", position: made(positionId("position-7")) } }),
      sendingAt(5_000),
    );
    const elsewhere = await world.send(
      send({ commandId: command("elsewhere"), to: { kind: "position", position: ELSEWHERE } }),
      sendingAt(6_000),
    );

    expect([never, elsewhere]).toEqual([
      { ok: false, error: { code: "message_recipient_unknown" } },
      { ok: false, error: { code: "message_recipient_unknown" } },
    ]);
    await expectNothingStored();
  });

  it("is message_recipient_unknown for a person role no one holds", async () => {
    // A topology applied with no role bindings, as no log holds today.
    await world.given(
      teamApplied("test", { lead: "position-5", worker: "position-6" }),
      created("position-5", "lead", "test"),
      bound("position-5", 1),
    );

    const result = await world.send(
      send({
        topology: made(topologyName("test")),
        sender: { kind: "position", position: made(positionId("position-5")), generation: 1 },
        to: { kind: "person_role", role: "owner" },
        kind: "inform",
      }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_unknown" } });
    expect(await world.bodies()).toEqual([]);
  });

  it("rejects inconsistent people decisions before append, including a dual holder counted for only one role", async () => {
    const bindings = topologyWorld();
    try {
      const event = ownerBound("ada");
      await bindings.given(firstOwnerBound("ada"));
      const before = await bindings.loadRoleBindings(BUILD);
      expect(() => checkPeople(before.model, { kind: "person_role", role: "admin" }, [])).toThrow("roles held");
      await bindings.given({ ...event, v: 2, payload: { ...event.payload, role: "admin" } });
      const { model } = await bindings.loadRoleBindings(BUILD);
      const both = { kind: "people", roles: ["owner", "admin"] } as const;
      const delivery = { recipient: { kind: "person", person: "ada", role: "owner" } } as const;
      const admins = { kind: "person_role", role: "admin" } as const;
      const admin = { recipient: { ...delivery.recipient, role: "admin" } } as const;
      expect(() => checkPeople(model, admins, [admin])).not.toThrow();
      expect(() => checkPeople(model, admins, [delivery])).toThrow("Unexpected delivery");
      expect(() => checkPeople(model, admins, [])).toThrow("Missing delivery");
      expect(() => checkPeople(model, admins, [admin, admin])).toThrow("Unexpected delivery");
      expect(() => checkPeople(model, both, [delivery])).not.toThrow();
      expect(() => checkPeople(model, { kind: "people", roles: ["owner"] }, [delivery])).toThrow("roles held");
      expect(() => checkPeople(model, both, [])).toThrow("Missing delivery");
      expect(() => checkPeople(model, both, [delivery, delivery])).toThrow("Unexpected delivery");
      expect(() => checkPeople(model, both, [{ recipient: { ...delivery.recipient, role: "admin" } }])).toThrow(
        "Unexpected delivery",
      );
    } finally {
      bindings.dispose();
    }
  });

  it("delivers to admins alone, or to everyone once while counting both roles", async () => {
    const event = ownerBound("holder");
    await world.given({ ...event, v: 2, payload: { ...event.payload, role: "admin" } });
    const sent = await world.send(
      send({ kind: "inform", to: { kind: "person_role", role: "admin" } }),
      sendingAt(5000),
    );
    expect(sent.ok).toBe(true);
    expect((await world.log()).slice(GIVEN + 1)).toMatchObject([
      { type: "MessageStored", v: 4, payload: { to: { kind: "person_role", role: "admin" } } },
      { type: "DeliveryCreated", v: 4, payload: { recipient: { person: "holder", role: "admin" } } },
    ]);
    await world.given({ ...ownerBound("ada"), v: 2, payload: { ...ownerBound("ada").payload, role: "admin" } });
    const all = await world.send(
      send({ commandId: command("all"), kind: "inform", to: { kind: "people" } }),
      sendingAt(6000, "all"),
    );
    expect(all.ok).toBe(true);
    expect(
      await world.inTransaction((_, tx) =>
        tx.query(
          "SELECT recipient, messages FROM send_counts WHERE recipient_kind = 'person_role' ORDER BY recipient",
          [],
        ),
      ),
    ).toEqual([
      { recipient: "admin", messages: 2 },
      { recipient: "owner", messages: 1 },
    ]);
    expect((await world.log()).slice(-3)).toMatchObject([
      { type: "MessageStored", v: 4, payload: { to: { kind: "people", roles: ["owner", "admin"] } } },
      { type: "DeliveryCreated", v: 4, payload: { recipient: { person: "ada", role: "owner" } } },
      { type: "DeliveryCreated", v: 4, payload: { recipient: { person: "holder", role: "admin" } } },
    ]);
  });

  it("stamps an admin's directive with the role that authorised it", async () => {
    const event = ownerBound("lin");
    await world.given({ ...event, v: 2, payload: { ...event.payload, role: "admin" } });
    const sent = await world.send(send({ sender: { kind: "person", person: "lin" } }), sendingAt(5000));
    expect(sent.ok).toBe(true);
    expect((await world.log()).slice(-2)).toMatchObject([
      { type: "MessageStored", v: 4, payload: { stamp: { role: "admin" } } },
      { type: "DeliveryCreated", v: 4, payload: { stamp: { role: "admin" } } },
    ]);
  });

  it("is send_not_authorised for a person holding no role, who learns nothing of the topology's positions", async () => {
    const lin = { kind: "person", person: "lin" } as const;

    const known = await world.send(send({ sender: lin }), sendingAt(5_000));
    const unknown = await world.send(
      send({
        commandId: command("unknown"),
        sender: lin,
        to: { kind: "position", position: made(positionId("position-7")) },
      }),
      sendingAt(6_000),
    );

    expect([known, unknown]).toEqual([
      { ok: false, error: { code: "send_not_authorised", grantKind: "direct" } },
      { ok: false, error: { code: "send_not_authorised", grantKind: "direct" } },
    ]);
    await expectNothingStored();
  });

  it("stays refused on a retry, and stores nothing then either", async () => {
    await world.given(bound(LEAD, 2));
    const first = await world.send(send(), sendingAt(5_000));

    const again = await world.send(
      send({ sender: { kind: "position", position: LEAD, generation: 2 } }),
      sendingAt(6_000),
    );

    expect(again).toEqual(first);
    expect(await world.bodies()).toEqual([]);
  });
});

describe("a send naming a retired position", () => {
  beforeEach(async () => {
    await world.given({
      type: "PositionRetired",
      v: 1,
      stream: { kind: "position", id: WORKER },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(900)),
      commandId: command("reapply"),
      payload: { topologyVersion: 2 },
    });
  });

  /** What a refused send leaves here: the retirement given, and nothing more. */
  async function expectNothingStoredAfterRetirement(): Promise<void> {
    expect(await world.log()).toHaveLength(GIVEN + 1);
    expect(await world.bodies()).toEqual([]);
    expect(world.notices()).toEqual([]);
  }

  it("is message_recipient_retired to one of the topology named, and stores nothing but the refusal", async () => {
    const result = await world.send(send(), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_retired" } });
    await expectNothingStoredAfterRetirement();
  });

  it("is message_recipient_retired to an owner too, who may direct every position", async () => {
    const result = await world.send(send({ sender: { kind: "person", person: "ada" } }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_retired" } });
    await expectNothingStoredAfterRetirement();
  });

  it("stays refused on a retry, which gives the stored refusal", async () => {
    const first = await world.send(send(), sendingAt(5_000));

    expect(await world.send(send(), sendingAt(6_000))).toEqual(first);
    await expectNothingStoredAfterRetirement();
  });

  // Judged before the generation, which a retired position admits none of: without that, the session would be told a
  // later session holds its position.
  it("is session_position_retired from one of the topology named, a stop, before its generation is judged", async () => {
    const result = await world.send(
      send({
        sender: { kind: "position", position: WORKER, generation: 1 },
        to: { kind: "position", position: LEAD },
        kind: "inform",
      }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "session_position_retired" } });
    await expectNothingStoredAfterRetirement();
  });

  it("is session_position_retired from it to a recipient retired too, the sender being judged first", async () => {
    const result = await world.send(
      send({ sender: { kind: "position", position: WORKER, generation: 1 }, kind: "inform" }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "session_position_retired" } });
  });

  it("is message_recipient_unknown for one of another topology, as for any of its positions", async () => {
    const result = await world.send(
      send({ topology: PROD, sender: { kind: "position", position: ELSEWHERE, generation: 1 } }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_unknown" } });
    expect(await world.log()).toHaveLength(GIVEN + 1);
  });
});

describe("a send to one session of a position (#360)", () => {
  const SESSION = { kind: "session", position: WORKER, generation: 1 } as const;

  it("stores the session addressed and the one delivery to it, and notifies its position", async () => {
    await world.given(bound(WORKER, 1));

    const result = await world.send(send({ to: SESSION }), sendingAt(5_000));

    expect(result).toEqual({ ok: true, value: { message: "id-1", deliveries: ["id-2"] } });
    const [stored, delivery] = (await world.log()).slice(GIVEN + 1);
    expect(stored).toMatchObject({
      type: "MessageStored",
      v: 4,
      payload: { to: SESSION, deliveries: [{ delivery: "id-2", recipient: SESSION }] },
    });
    expect(delivery).toMatchObject({ type: "DeliveryCreated", v: 4, payload: { recipient: SESSION } });
    expect(world.notices()).toEqual([WORKER]);
  });

  it("reaches a draining session, which still holds its position until its drain ends", async () => {
    await world.given(bound(WORKER, 1), {
      type: "PositionDrainApplied",
      v: 1,
      stream: { kind: "position", id: WORKER },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(900)),
      commandId: command("reapply"),
      payload: { topologyVersion: 2, generation: 1 },
    });

    // An owner may send to a draining position, and so to its session.
    const result = await world.send(send({ sender: { kind: "person", person: "ada" }, to: SESSION }), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });

  it("is message_recipient_session_not_current once a later session holds the position, storing nothing", async () => {
    await world.given(bound(WORKER, 1), bound(WORKER, 2));

    const result = await world.send(send({ to: SESSION }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_session_not_current" } });
    expect(await world.log()).toHaveLength(GIVEN + 2);
    expect(await world.bodies()).toEqual([]);
    expect(world.notices()).toEqual([]);
  });

  it("is message_recipient_session_not_current for a generation not yet bound, and for a position no session holds", async () => {
    const unbound = await world.send(send({ to: SESSION }), sendingAt(5_000));
    await world.given(bound(WORKER, 1));
    const ahead = await world.send(
      send({ commandId: command("ahead"), to: { ...SESSION, generation: 2 } }),
      sendingAt(6_000),
    );

    expect([unbound, ahead]).toEqual([
      { ok: false, error: { code: "message_recipient_session_not_current" } },
      { ok: false, error: { code: "message_recipient_session_not_current" } },
    ]);
    expect(await world.bodies()).toEqual([]);
  });

  it("is judged after the grant: a sender the check refuses learns nothing of the position's sessions", async () => {
    await world.given(bound(WORKER, 1));

    // The worker may not direct the lead, whose first session holds its position, nor any session of it.
    const result = await world.send(
      send({
        sender: { kind: "position", position: WORKER, generation: 1 },
        to: { kind: "session", position: LEAD, generation: 2 },
      }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "send_not_authorised", grantKind: "direct" } });
  });

  it("is judged before the body: an empty body to a session not current gives the session's refusal", async () => {
    const result = await world.send(send({ to: SESSION, body: "" }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_session_not_current" } });
  });

  it("is message_recipient_unknown for a position of another topology, as a send to the position is", async () => {
    const result = await world.send(
      send({ to: { kind: "session", position: ELSEWHERE, generation: 1 } }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_unknown" } });
  });

  it("is message_recipient_retired for a position an apply retired, whatever session it names", async () => {
    // Retired while no session held it: one that was held drains first, and its last session's mail goes back.
    await world.given({
      type: "PositionRetired",
      v: 1,
      stream: { kind: "position", id: WORKER },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(900)),
      commandId: command("reapply"),
      payload: { topologyVersion: 2 },
    });

    const result = await world.send(send({ to: SESSION }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_retired" } });
  });

  it("stays refused on a retry once a later session holds it, from the stored refusal", async () => {
    await world.given(bound(WORKER, 1), bound(WORKER, 2));
    const first = await world.send(send({ to: SESSION }), sendingAt(5_000));

    expect(await world.send(send({ to: SESSION }), sendingAt(6_000))).toEqual(first);
    expect(await world.outcomes()).toEqual([
      {
        command_id: "send",
        command_name: "SendMessage",
        outcome: JSON.stringify({
          kind: "error",
          error: {
            code: "message_recipient_session_not_current",
            sender: { kind: "position", position: LEAD, generation: 1 },
          },
        }),
      },
    ]);
  });
});

describe("sending the same command twice", () => {
  it("stores one message and one body, and returns the same message id", async () => {
    const first = await world.send(send(), sendingAt(5_000));

    // Pin the encoding. A change would turn a retry after upgrade into a conflict.
    expect(
      await world.inTransaction((_, tx) =>
        tx.query("SELECT request_fingerprint FROM command_outcomes WHERE command_id = ?", ["send"]),
      ),
    ).toEqual([{ request_fingerprint: "efdedff50199af89605f687678981dc7adbd6a226c52ab5cf622d696dcb540c3" }]);

    // A later time and other new ids: the stored outcome decides.
    const again = await world.send(send(), {
      now: made(instant(9_000)),
      newId: () => "id-9",
    });

    expect(again).toEqual(first);
    expect(first.ok && first.value.message).toBe("id-1");
    expect(await world.log()).toHaveLength(GIVEN + 2);
    expect(await world.bodies()).toEqual([{ message_id: "id-1", body: BODY, recorded_at: 5_000 }]);
  });

  it("notifies again, since a notice is only a hint and the first may have been lost", async () => {
    await world.send(send(), sendingAt(5_000));

    await world.send(send(), sendingAt(6_000));

    expect(world.notices()).toEqual([WORKER, WORKER]);
  });

  it("refuses a different sender or request without changing the original outcome", async () => {
    const first = await world.send(send(), sendingAt(5000));
    const changes: Partial<SendMessage>[] = [
      { collectWithin: made(duration(900_000)) },
      { body: `${BODY} ` },
      { kind: "inform" },
      { reference: "https://example.invalid" },
      { topology: PROD },
      { sender: { kind: "person", person: "ada" } },
      { sender: { kind: "position", position: WORKER, generation: 1 } },
      { to: { kind: "position", position: LEAD } },
      { to: { kind: "session", position: WORKER, generation: 1 } },
    ];
    for (const change of changes) {
      expect(await world.send(send(change), sendingAt(6000))).toEqual({
        ok: false,
        error: { code: "send_request_changed" },
      });
    }
    expect(world.notices()).toEqual([WORKER]);
    expect(await world.send(send(), sendingAt(7000))).toEqual(first);
    expect(await world.log()).toHaveLength(GIVEN + 2);
  });

  it("keeps a people send across a new binding but refuses a switch to a single role", async () => {
    const request = send({ kind: "inform", to: { kind: "people" } });
    const first = await world.send(request, sendingAt(5000));
    expect(first.ok).toBe(true);
    const event = ownerBound("holder");
    await world.given({ ...event, v: 2, payload: { ...event.payload, role: "admin" } });
    expect(await world.send(request, sendingAt(6000, "retry"))).toEqual(first);
    for (const role of ["owner", "admin"] as const) {
      expect(await world.send({ ...request, to: { kind: "person_role", role } }, sendingAt(7000))).toEqual({
        ok: false,
        error: { code: "send_request_changed" },
      });
    }
    expect(await world.log()).toHaveLength(GIVEN + 3);
  });

  it("binds a refusal to the original request, including the recipient generation", async () => {
    const request = send({ to: { kind: "session", position: WORKER, generation: 5 } });
    const first = await world.send(request, sendingAt(5000));
    expect(first.ok).toBe(false);
    expect(
      await world.send(send({ to: { kind: "session", position: WORKER, generation: 6 } }), sendingAt(6000)),
    ).toEqual({
      ok: false,
      error: { code: "send_request_changed" },
    });
    expect(await world.send(request, sendingAt(7000))).toEqual(first);
    expect(await world.log()).toHaveLength(GIVEN);
  });

  it("reopens a pre-fingerprint workspace and replays its success and refusal", async () => {
    const empty = send({ commandId: command("empty"), body: "" });
    const first = await world.send(send(), sendingAt(5000));
    const refused = await world.send(empty, sendingAt(6000, "empty"));
    expect(refused).toEqual({ ok: false, error: { code: "message_body_empty" } });
    await world.inTransaction(async (_, tx) => {
      await tx.exec("DROP INDEX person_sent", []);
      await tx.exec("DROP INDEX inbox_collection", []);
      await tx.exec("ALTER TABLE inbox DROP COLUMN collect_by", []);
      await tx.exec("ALTER TABLE command_outcomes DROP COLUMN request_fingerprint", []);
      await olderMigrations(tx, 31);
    });
    expect(await world.send(send(), sendingAt(7000))).toEqual(first);
    expect(await world.send({ ...empty, body: BODY }, sendingAt(8000))).toEqual(refused);
    await expect(world.send(send({ sender: { kind: "person", person: "ada" } }), sendingAt(9000))).rejects.toThrow(
      /another sender/,
    );
    await expect(world.send({ ...empty, sender: { kind: "person", person: "ada" } }, sendingAt(9000))).rejects.toThrow(
      /another sender/,
    );
    expect(await world.log()).toHaveLength(GIVEN + 2);
  });

  it("returns the first outcome to the same position's next session, whose generation differs", async () => {
    const first = await world.send(send(), sendingAt(5_000));
    await world.given(bound(LEAD, 2));

    const again = await world.send(
      send({ sender: { kind: "position", position: LEAD, generation: 2 } }),
      sendingAt(6_000),
    );

    expect(again).toEqual(first);
  });
});

describe("a send to the owners of a topology", () => {
  beforeEach(async () => {
    await world.given(ownerBound("grace"));
  });

  it("makes one delivery for each person holding the role at the time of the send, in the order bound", async () => {
    const result = await world.send(
      send({ kind: "inform", to: { kind: "person_role", role: "owner" } }),
      sendingAt(5_000),
    );

    const recipients = [
      { kind: "person", person: "ada", role: "owner" },
      { kind: "person", person: "grace", role: "owner" },
    ];
    expect(result).toEqual({
      ok: true,
      value: {
        message: "id-1",
        deliveries: ["id-2", "id-3"],
      },
    });
    const events = (await world.log()).slice(GIVEN + 1);
    expect(events.slice(1).map((event) => event.v)).toEqual([4, 4]);
    expect(events.map((event) => [event.type, event.stream.id, event.payload.recipient])).toEqual([
      ["MessageStored", "id-1", undefined],
      ["DeliveryCreated", "id-2", recipients[0]],
      ["DeliveryCreated", "id-3", recipients[1]],
    ]);
    expect(events[0]?.payload).toMatchObject({
      to: { kind: "person_role", role: "owner" },
      stamp: {
        actedAs: "position",
        topology: "build",
        topologyVersion: 1,
        membership: { role: "lead", team: "payments" },
        grantKind: "message",
      },
    });
  });

  it("gives a person bound afterwards no delivery of it", async () => {
    await world.send(send({ kind: "inform", to: { kind: "person_role", role: "owner" } }), sendingAt(5_000));

    await world.given(ownerBound("lin"));

    const { state } = (await world.loadMessage(made(messageId("id-1")))).model;
    if (state.status !== "stored") throw new Error("Expected the message stored");
    expect(state.deliveries.map(({ recipient }) => recipient.kind === "person" && recipient.person)).toEqual([
      "ada",
      "grace",
    ]);
    const deliveredTo = (await world.log())
      .filter((event) => event.type === "DeliveryCreated")
      .map((event) => event.payload.recipient);
    expect(deliveredTo).not.toContainEqual({ kind: "person", person: "lin", role: "owner" });
  });

  it("is refused for a direct: no position may direct a person", async () => {
    const result = await world.send(
      send({ kind: "direct", to: { kind: "person_role", role: "owner" } }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "send_not_authorised", grantKind: "direct" } });
  });
});

describe("an owner's send", () => {
  const ADA = { kind: "person", person: "ada" } as const;

  it("a sender who keeps only admin after losing ownership can retry their original send", async () => {
    const event = ownerBound("lin");
    await world.given(
      { ...event, commandId: command("admin"), v: 2, payload: { ...event.payload, role: "admin" } },
      event,
    );
    const request = send({ sender: { kind: "person", person: "lin" } });
    const first = await world.send(request, sendingAt(5000));
    expect(first.ok).toBe(true);
    expect((await world.log()).at(-1)?.payload).toMatchObject({ stamp: { role: "owner" } });

    await world.given({
      ...event,
      commandId: command("remove-owner"),
      type: "RoleUnbound",
      v: 2,
      payload: { person: "lin", role: "owner", unboundBy: { kind: "person", id: "ada" } },
    });
    expect(await world.send(request, sendingAt(6000, "retry"))).toEqual(first);
  });

  it("to a position of their topology is stamped as a person's", async () => {
    const result = await world.send(send({ sender: ADA }), sendingAt(5_000));

    expect(result.ok).toBe(true);
    const [stored, delivered] = (await world.log()).slice(GIVEN);
    const stamp = {
      actedAs: "person",
      topology: "build",
      topologyVersion: 1,
      person: "ada",
      role: "owner",
      grantKind: "direct",
    };
    expect(stored?.payload).toMatchObject({ sender: ADA, stamp });
    expect(delivered?.payload).toMatchObject({ sender: ADA, stamp });
  });

  it("keeps verified person methods off a session's message", async () => {
    expect((await world.send(send({ sentWith: "token" }), sendingAt(5000))).ok).toBe(true);
    const [stored] = (await world.log()).slice(GIVEN);
    expect(stored?.payload).not.toHaveProperty("sentWith");
  });

  it("leaves the method absent in version 4 when no verification method was recorded", async () => {
    await world.send(send({ sender: ADA }), sendingAt(5_000));

    const [stored] = (await world.log()).slice(GIVEN);
    expect(stored).toMatchObject({ type: "MessageStored", v: 4, payload: { sender: ADA } });
    expect(Object.keys(stored?.payload ?? {})).not.toContain("sentWith");
  });

  it("to a position of another topology is refused, and stores nothing", async () => {
    const result = await world.send(
      send({ sender: ADA, to: { kind: "position", position: ELSEWHERE } }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_unknown" } });
    await expectNothingStored();
  });

  it("naming another topology, where they hold no role, is refused as any sender without a grant", async () => {
    const result = await world.send(
      send({ topology: PROD, sender: ADA, to: { kind: "position", position: ELSEWHERE } }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "send_not_authorised", grantKind: "direct" } });
  });

  it("to the owners is refused: no grant reaches people from a person", async () => {
    const result = await world.send(
      send({ sender: ADA, kind: "inform", to: { kind: "person_role", role: "owner" } }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "send_not_authorised", grantKind: "message" } });
  });
});

describe("ids the call context gave already in use", () => {
  it("throws for a message id already stored, and stores nothing", async () => {
    await world.send(send(), sendingAt(5_000));

    await expect(world.send(send({ commandId: command("again") }), sendingAt(6_000))).rejects.toThrow(
      /Message id-1 is already stored: the call context gave an id already in use/,
    );
    expect(await world.log()).toHaveLength(GIVEN + 2);
    expect(await world.bodies()).toHaveLength(1);
  });

  it("throws for a delivery id already created, and keeps no message, delivery or body of the send", async () => {
    await world.send(send(), sendingAt(5_000, "earlier"));
    // The delivery the next send makes takes the id of the one made above.
    let issued = 0;
    const reused = { now: made(instant(6_000)), newId: () => (issued++ === 0 ? "fresh" : "earlier-2") };

    await expect(world.send(send({ commandId: command("again") }), reused)).rejects.toThrow(
      /Policy CreateDeliveries was refused delivery_already_created on MessageStored in message\/fresh/,
    );
    expect(await world.log()).toHaveLength(GIVEN + 2);
    expect(await world.bodies()).toEqual([{ message_id: "earlier-1", body: BODY, recorded_at: 5_000 }]);
    expect(await world.outcomes()).toHaveLength(1);
    expect(world.notices()).toEqual([WORKER]);
  });

  it("refuses to load a message stream with a second MessageStored", async () => {
    await world.send(send(), sendingAt(5_000));
    const [stored] = (await world.log()).slice(GIVEN);
    if (stored === undefined) throw new Error("Expected the message stored");
    const { streamVersion: _version, sequence: _sequence, recordedAt: _at, ...event } = stored;
    await world.given(event);

    await expect(world.loadMessage(made(messageId("id-1")))).rejects.toThrow(
      /MessageStored cannot follow a message that is stored, in message\/id-1 at stream version 2/,
    );
  });
});

it("restores the alarm for an unbound position after a lost wake and never recreates a cleared mark", async () => {
  const request = send({ collectWithin: made(duration(900_000)) });
  const lost = world.unopened((core, host) =>
    core.sendMessage(
      {
        ...host,
        wake: {
          callAt: async () => {
            throw new Error("lost wake");
          },
        },
      },
      { command: request, context: sendingAt(5_000) },
    ),
  );
  await expect(lost).rejects.toThrow("lost wake");
  const retry = async (at: number) =>
    world.unopened(async (core, host) => {
      const before = host.wake.asked.length;
      const sent = await core.sendMessage(host, { command: request, context: sendingAt(at, "retry") });
      expect(sent).toMatchObject({ ok: true, value: { collectBy: 905_000 } });
      return host.wake.asked.slice(before);
    });
  expect(await retry(6_000)).toEqual([905_001]);
  await world.unopened((core, host) =>
    core.runDue(host, {
      context: sendingAt(905_001, "alarm"),
      passedOver: ({ error }) => {
        throw error;
      },
    }),
  );
  expect(await retry(905_002)).toEqual([]);
  expect((await world.log()).slice(GIVEN).map((event) => event.type)).toEqual([
    "MessageStored",
    "DeliveryCreated",
    "DeliveryReturned",
  ]);
  expect(await world.query("SELECT * FROM due WHERE kind = 'collection'")).toEqual([]);
});

it("rolls back the entire send if its collection mark cannot be stored", async () => {
  await world.exec(
    "CREATE TRIGGER interrupt_mark BEFORE INSERT ON due WHEN NEW.kind = 'collection' BEGIN SELECT RAISE(ABORT, 'interrupted mark'); END",
  );
  await expect(world.send(send({ collectWithin: made(duration(900_000)) }), sendingAt(5_000))).rejects.toThrow(
    /interrupted mark/,
  );
  await expectNothingStored();
  expect(await world.query("SELECT * FROM inbox")).toEqual([]);
  expect(await world.outcomes()).toEqual([]);
});
