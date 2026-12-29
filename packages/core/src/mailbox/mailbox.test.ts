import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD,
  bound,
  created,
  delivery,
  deliveryCreated,
  ELSEWHERE,
  LEAD,
  type MessageWorld,
  messageWorld,
  PROD,
  retired,
  SPARE,
  sendingAt,
  teamApplied,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent, StoredEvent } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import type { MailboxCaller } from "../mailbox-caller/mailbox-caller.ts";
import type { SendMessage } from "../message/message.ts";
import type { Result } from "../result/result.ts";
import type { RoleUnbound } from "../role-bindings/role-bindings.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import type { TopologyApplied } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { parsePositionKey } from "../topology-document/topology-names.ts";
import type { FetchMessage, ReceivedMail, ReceiveError, ReceiveMail } from "./mailbox.ts";

// Given a topology, its positions, their sessions and its owner, and mail
// sent to them, when a mailbox's owner receives or fetches, then what comes
// back, the handovers in the log, the outcomes stored and the inbox.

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

const THE_WORKER: MailboxCaller = { kind: "position", position: WORKER, generation: 1 };
const THE_LEAD: MailboxCaller = { kind: "position", position: LEAD, generation: 1 };
const ADA: MailboxCaller = { kind: "person", person: "ada" };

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

async function sent(message: SendMessage, prefix: string, at = 5_000): Promise<readonly string[]> {
  const result = await world.send(message, sendingAt(at, prefix));
  if (!result.ok) throw new Error(`The send was refused: ${result.error.code}`);
  return result.value.deliveries;
}

function receiving(caller: MailboxCaller, after = 0): ReceiveMail {
  return { topology: BUILD, caller, after, returns: "passed_over" };
}

function fetching(caller: MailboxCaller, id: string): FetchMessage {
  return { topology: BUILD, caller, delivery: delivery(id) };
}

function received(result: Result<ReceivedMail, ReceiveError>): ReceivedMail {
  if (!result.ok) throw new Error(`The receive was refused: ${result.error.code}`);
  return result.value;
}

const deliveries = (mail: ReceivedMail): readonly string[] => mail.notices.map((notice) => notice.delivery);

/** The handovers in the log, as which delivery, by which command, with what. */
async function handovers(): Promise<readonly Pick<StoredEvent, "stream" | "commandId" | "payload">[]> {
  return (await world.log())
    .filter((event) => event.type === "DeliveryHandedOver")
    .map(({ stream, commandId, payload }) => ({ stream, commandId, payload }));
}

describe("receiving", () => {
  it("returns a sent message once: a receive from the cursor the first returned does not return it again", async () => {
    await sent(send(), "id");

    const first = received(await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive")));

    expect(first).toEqual({
      notices: [{ delivery: "id-2", message: "id-1", cursor: GIVEN + 2 }],
      returns: [],
      next: GIVEN + 2,
    });
    expect(await world.receive(receiving(THE_WORKER, first.next), sendingAt(7_000, "again"))).toEqual({
      ok: true,
      value: { notices: [], returns: [], next: GIVEN + 2 },
    });
  });

  it("hands each delivery returned over, by a command of its own, naming the route and the session's generation", async () => {
    await sent(send({ commandId: command("a") }), "a");
    await sent(send({ commandId: command("b") }), "b");

    await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive"));

    expect(await handovers()).toEqual([
      {
        stream: { kind: "delivery", id: "a-2" },
        commandId: "receive-1",
        payload: { route: "receive", generation: 1 },
      },
      {
        stream: { kind: "delivery", id: "b-2" },
        commandId: "receive-2",
        payload: { route: "receive", generation: 1 },
      },
    ]);
    const log = await world.log();
    expect(log.at(-1)).toMatchObject({ assertedBy: { kind: "control_plane" }, occurredAt: 6_000, recordedAt: 6_000 });
    expect((await world.outcomes()).filter((row) => row.command_name === "HandOverDelivery")).toEqual([
      expect.objectContaining({ command_id: "receive-1" }),
      expect.objectContaining({ command_id: "receive-2" }),
    ]);
  });

  it("returns the same deliveries in the same order from an old cursor, and records a handover only of the one not given before", async () => {
    await sent(send({ commandId: command("a") }), "a");
    await sent(send({ commandId: command("b") }), "b");
    const first = received(await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive")));
    await sent(send({ commandId: command("c") }), "c");

    const again = received(await world.receive(receiving(THE_WORKER), sendingAt(7_000, "again")));

    expect(deliveries(first)).toEqual(["a-2", "b-2"]);
    expect(deliveries(again)).toEqual(["a-2", "b-2", "c-2"]);
    expect(again.notices.slice(0, 2)).toEqual(first.notices);
    expect((await handovers()).map((each) => [each.stream.id, each.commandId])).toEqual([
      ["a-2", "receive-1"],
      ["b-2", "receive-2"],
      ["c-2", "again-1"],
    ]);
  });

  it("appends nothing and stores no outcome when there is no mail", async () => {
    await sent(send({ to: { kind: "position", position: LEAD }, sender: ADA }), "id");
    const log = await world.log();
    const outcomes = await world.outcomes();

    expect(await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive"))).toEqual({
      ok: true,
      value: { notices: [], returns: [], next: 0 },
    });
    expect(await world.log()).toEqual(log);
    expect(await world.outcomes()).toEqual(outcomes);
  });

  it("returns at once with nothing, though mail comes a moment later", async () => {
    const answer = world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive"));

    expect(await answer).toEqual({ ok: true, value: { notices: [], returns: [], next: 0 } });
    await sent(send(), "id");
    expect(deliveries(received(await world.receive(receiving(THE_WORKER), sendingAt(7_000, "again"))))).toEqual([
      "id-2",
    ]);
  });

  it("returns a person's mail under any role, from every send to the role they hold", async () => {
    await sent(send({ to: { kind: "person_role", role: "owner" }, kind: "inform" }), "id");

    const mail = received(await world.receive(receiving(ADA), sendingAt(6_000, "receive")));

    expect(deliveries(mail)).toEqual(["id-2"]);
    expect(await handovers()).toEqual([
      { stream: { kind: "delivery", id: "id-2" }, commandId: "receive-1", payload: { route: "receive" } },
    ]);
  });

  it("returns a position's mail to its later session, though an earlier one was given it", async () => {
    await sent(send(), "id");
    await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive"));
    await world.given(bound(WORKER, 2));

    const later = received(await world.receive(receiving({ ...THE_WORKER, generation: 2 }), sendingAt(7_000, "later")));

    expect(deliveries(later)).toEqual(["id-2"]);
    expect((await handovers()).map((each) => each.payload)).toEqual([
      { route: "receive", generation: 1 },
      { route: "receive", generation: 2 },
    ]);
  });

  it("returns a session its position's mail and its own, never an earlier or later session's (#360)", async () => {
    await world.given(
      deliveryCreated("to-the-position", { kind: "position", position: WORKER }),
      deliveryCreated("to-the-first", { kind: "session", position: WORKER, generation: 1 }),
      deliveryCreated("to-the-second", { kind: "session", position: WORKER, generation: 2 }),
    );
    // Given events reach no projector, so the inbox is rebuilt from the log on the next call.
    await world.exec("DELETE FROM projector_versions WHERE projector = 'inbox'");

    const first = received(await world.receive(receiving(THE_WORKER), sendingAt(6_000, "first")));
    await world.given(bound(WORKER, 2));
    const second = received(
      await world.receive(receiving({ ...THE_WORKER, generation: 2 }), sendingAt(7_000, "second")),
    );

    expect(deliveries(first)).toEqual(["to-the-position", "to-the-first"]);
    expect(deliveries(second)).toEqual(["to-the-position", "to-the-second"]);
  });

  it("moves the inbox's row to handed over at the first handover, where later ones leave it", async () => {
    await sent(send({ commandId: command("a") }), "a");
    await sent(send({ commandId: command("b") }), "b");
    const states = async () => (await world.inbox({ kind: "position", position: WORKER })).entries.map((e) => e.state);
    expect(await states()).toEqual(["created", "created"]);

    await world.fetch(fetching(THE_WORKER, "a-2"), sendingAt(6_000, "fetch"));
    expect(await states()).toEqual(["handed_over", "created"]);

    await world.receive(receiving(THE_WORKER), sendingAt(7_000, "receive"));
    expect(await states()).toEqual(["handed_over", "handed_over"]);
  });

  describe("with 101 deliveries in the mailbox", () => {
    // Given as events in one call, not sent one by one: 101 sends are 101
    // calls, each loading the core afresh, which passed the hook's time limit
    // on a busy runner (#542). Sending is tested above; these tests read.
    // They come from the lead, past the pair's bound of 50 untaken that a send
    // would refuse (#381), which none of these reads looks at.
    beforeEach(async () => {
      await world.given(
        ...Array.from({ length: 101 }, (_, index) =>
          deliveryCreated(`s${index}`, { kind: "position", position: WORKER }),
        ),
      );
      // Given events reach no projector, so the inbox is rebuilt from the log on the next call.
      await world.exec("DELETE FROM projector_versions WHERE projector = 'inbox'");
    });

    it("returns at most 100 and hands over those alone, and the next receive returns the 101st", async () => {
      const first = received(await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive")));

      expect(first.notices).toHaveLength(100);
      expect(await handovers()).toHaveLength(100);
      expect(first.next).toBe(first.notices.at(-1)?.cursor);

      const rest = received(await world.receive(receiving(THE_WORKER, first.next), sendingAt(7_000, "again")));
      expect(deliveries(rest)).toEqual(["s100"]);
      expect(await handovers()).toHaveLength(101);
    });
  });
});

describe("the cursor a receive is given", () => {
  it.each([0, Number.MAX_SAFE_INTEGER])("is accepted at %d", async (after) => {
    expect(await world.receive(receiving(THE_WORKER, after), sendingAt(6_000, "receive"))).toEqual({
      ok: true,
      value: { notices: [], returns: [], next: after },
    });
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "is refused at %d as receive_cursor_invalid",
    async (after) => {
      expect(await world.receive(receiving(THE_WORKER, after), sendingAt(6_000, "receive"))).toEqual({
        ok: false,
        error: { code: "receive_cursor_invalid" },
      });
    },
  );
});

describe("who may receive", () => {
  beforeEach(async () => {
    await sent(send(), "id");
  });

  it("refuses an earlier session of the position as mailbox_session_not_current, handing nothing over", async () => {
    await world.given(bound(WORKER, 2));

    expect(await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive"))).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(await handovers()).toEqual([]);
  });

  it("refuses an earlier session though its mailbox is empty", async () => {
    await world.given(bound(LEAD, 2));

    expect(await world.receive(receiving(THE_LEAD), sendingAt(6_000, "receive"))).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
  });

  it.each([
    ["of another topology than the call names", { ...THE_WORKER, position: ELSEWHERE }, BUILD],
    ["named in a topology it is not of", THE_WORKER, PROD],
  ])("refuses a position %s as mailbox_unknown", async (_name, caller, topology) => {
    await world.given(
      teamApplied("prod", { lead: ELSEWHERE, worker: "position-8" }),
      created(ELSEWHERE, "lead", "prod"),
      bound(ELSEWHERE, 1),
    );

    expect(
      await world.receive({ topology, caller, after: 0, returns: "passed_over" }, sendingAt(6_000, "receive")),
    ).toEqual({
      ok: false,
      error: { code: "mailbox_unknown" },
    });
    expect(await handovers()).toEqual([]);
  });

  it("tells a session of a position an apply retired to stop, with session_position_retired, before its generation is judged", async () => {
    await world.given(created(SPARE, "worker"), retired(SPARE));

    expect(
      await world.receive(receiving({ kind: "position", position: SPARE, generation: 1 }), sendingAt(6_000, "receive")),
    ).toEqual({ ok: false, error: { code: "session_position_retired" } });
  });

  // A fetch judges its caller in the handover alone, whose stored refusal must read the code back.
  it("tells a session of a position an apply retired that fetches a delivery to stop, and hands nothing over", async () => {
    await world.given(created(SPARE, "worker"), retired(SPARE));

    expect(
      await world.fetch(
        fetching({ kind: "position", position: SPARE, generation: 1 }, "id-2"),
        sendingAt(6_000, "fetch"),
      ),
    ).toEqual({ ok: false, error: { code: "session_position_retired" } });
    expect(await handovers()).toEqual([]);
  });

  it("lets the session of a draining position receive, fetch and ack its mail through to processing, which its narrowed token still allows", async () => {
    // Nothing writes a drain yet, so the apply that drains the worker is recorded after the mail, as a re-apply
    // would record it: version 2 holds the lead alone, kept and carried to version 2, and retires the worker's
    // key, as every apply that takes a key away does, while the worker, whose first session is bound, drains.
    const document = normaliseTopology({ topology: "build", teams: { payments: { lead: { role: "lead" } } } });
    if (!document.ok) throw new Error("The given topology does not normalise");
    const lead = made(parsePositionKey("payments/lead"));
    const worker = made(parsePositionKey("payments/worker"));
    const at = made(instant(5_500));
    const control = { kind: "control_plane" } as const;
    await world.record(
      [
        {
          type: "TopologyApplied",
          v: 6,
          stream: { kind: "topology", id: "build" },
          assertedBy: control,
          occurredAt: at,
          commandId: command("reapply"),
          payload: {
            version: 2,
            document: document.value,
            grants: grantSet(document.value),
            positions: [{ key: lead, id: LEAD }],
            added: [],
            kept: [lead],
            retired: [{ key: worker, id: WORKER }],
            terminated: [],
            appliedBy: { kind: "person", id: "ada" },
          },
        } satisfies TopologyApplied,
        {
          type: "PositionVersionApplied",
          v: 1,
          stream: { kind: "position", id: LEAD },
          assertedBy: control,
          occurredAt: at,
          commandId: command("reapply"),
          payload: { topologyVersion: 2 },
        },
        {
          type: "PositionDrainApplied",
          v: 2,
          stream: { kind: "position", id: WORKER },
          assertedBy: control,
          occurredAt: at,
          commandId: command("reapply"),
          payload: { topologyVersion: 2, generation: 1 },
        },
      ],
      at,
    );
    // A log no apply could write would fail the first mailbox operation that loads the topology, for the wrong reason.
    expect((await world.loadTopology(BUILD)).model.state).toMatchObject({ version: 2 });

    const mail = received(await world.receive(receiving(THE_WORKER), sendingAt(6_000, "receive")));
    const receipt = await world.ackReceipt(
      { commandId: command("receipt"), delivery: delivery("id-2"), topology: BUILD, caller: THE_WORKER },
      sendingAt(7_000, "unused"),
    );
    const fetched = await world.fetch(fetching(THE_WORKER, "id-2"), sendingAt(8_000, "fetch"));
    const processing = await world.ackProcessing(
      {
        commandId: command("processing"),
        delivery: delivery("id-2"),
        topology: BUILD,
        caller: THE_WORKER,
      },
      sendingAt(9_000, "unused"),
    );

    expect(deliveries(mail)).toEqual(["id-2"]);
    expect(receipt).toEqual({ ok: true, value: undefined });
    expect(fetched).toMatchObject({ ok: true, value: { kind: "direct", body: BODY } });
    expect(processing).toEqual({ ok: true, value: undefined });
    // The fetch after the receipt hands the delivery to the session the receive gave it, which adds no fact (#417).
    expect((await world.log()).slice(-3)).toMatchObject([
      {
        type: "DeliveryHandedOver",
        stream: { kind: "delivery", id: "id-2" },
        payload: { route: "receive", generation: 1 },
      },
      { type: "ReceiptAcked", stream: { kind: "delivery", id: "id-2" }, payload: { generation: 1 } },
      {
        type: "ProcessingAcked",
        stream: { kind: "delivery", id: "id-2" },
        payload: { generation: 1 },
      },
    ]);
  });

  it("refuses a person who holds no role in the topology as mailbox_unknown", async () => {
    expect(await world.receive(receiving({ kind: "person", person: "grace" }), sendingAt(6_000, "receive"))).toEqual({
      ok: false,
      error: { code: "mailbox_unknown" },
    });
  });

  /**
   * Receives as `caller`, with `change` appended to its stream before the
   * receive's `before`th transaction: the first is the read, and each
   * handover one more.
   */
  async function receiveChangedAt(change: {
    readonly caller: MailboxCaller;
    readonly event: NewEvent;
    readonly expectedVersion: number;
    readonly before: number;
  }) {
    return world.unopened(async (core, host) => {
      await core.openWorkspace(host.storage, { at: made(core.instant(6_000)) });
      let transactions = 0;
      const storage: Storage = {
        transaction: async (work) => {
          transactions += 1;
          if (transactions === change.before) {
            await host.storage.transaction(async (tx) => {
              const appended = await core.appendEvents(tx, {
                stream: change.event.stream,
                expectedVersion: change.expectedVersion,
                recordedAt: made(core.instant(6_000)),
                events: [change.event],
              });
              if (!appended.ok) throw new Error(appended.error.code);
            });
          }
          return host.storage.transaction(work);
        },
      };
      return core.receiveMail({ storage }, { request: receiving(change.caller), context: sendingAt(6_000, "receive") });
    });
  }

  const receiveReplacedAt = (before: number) =>
    receiveChangedAt({ caller: THE_WORKER, event: bound(WORKER, 2), expectedVersion: 2, before });

  it("stops at the person's role unbound while it hands over, returning what it handed over before", async () => {
    await sent(send({ commandId: command("a"), to: { kind: "person_role", role: "owner" }, kind: "inform" }), "a");
    await sent(send({ commandId: command("b"), to: { kind: "person_role", role: "owner" }, kind: "inform" }), "b");
    // A topology keeps an owner, so grace is bound before ada is unbound.
    await world.given({
      ...firstOwnerBound("grace"),
      assertedBy: { kind: "person", id: "ada" },
      commandId: command("bind-grace"),
      payload: { person: "grace", role: "owner", boundBy: { kind: "person", id: "ada" } },
    });
    const unbound: RoleUnbound = {
      type: "RoleUnbound",
      v: 1,
      stream: { kind: "role-bindings", id: "build" },
      assertedBy: { kind: "person", id: "ada" },
      occurredAt: made(instant(6_000)),
      commandId: command("unbind-ada"),
      payload: { person: "ada", role: "owner", unboundBy: { kind: "person", id: "ada" } },
    };

    const answer = await receiveChangedAt({ caller: ADA, event: unbound, expectedVersion: 2, before: 3 });

    expect(answer).toMatchObject({ ok: true, value: { notices: [{ delivery: "a-2" }] } });
    expect((await handovers()).map((each) => each.stream.id)).toEqual(["a-2"]);
  });

  it("stops at a later session bound while it hands over, returning what it handed over before", async () => {
    await sent(send({ commandId: command("b") }), "b");

    const answer = await receiveReplacedAt(3);

    expect(answer).toEqual({
      ok: true,
      value: { notices: [{ delivery: "id-2", message: "id-1", cursor: GIVEN + 2 }], returns: [], next: GIVEN + 2 },
    });
    expect((await handovers()).map((each) => each.stream.id)).toEqual(["id-2"]);
  });

  describe("with a return between its deliveries", () => {
    /**
     * The lead's mail to the worker at GIVEN + 2, sent before each test, and
     * at GIVEN + 6, and a return
     * of the worker's own mail to the lead at GIVEN + 4, written as the inbox
     * would key it: the worker's mail came back to its mailbox.
     */
    async function returnBetween(): Promise<void> {
      await sent(
        send({
          commandId: command("r"),
          sender: { kind: "position", position: WORKER, generation: 1 },
          to: { kind: "position", position: LEAD },
          kind: "inform",
        }),
        "r",
      );
      await sent(send({ commandId: command("b") }), "b");
      await world.exec(
        `INSERT INTO inbox_returns (sequence, delivery_id, mailbox, message_id, recipient, sender, kind, reason, returned_at)
         SELECT sequence, delivery_id, ?, message_id, ?, sender, kind, 'no_session', 5000 FROM inbox WHERE delivery_id = 'r-2'`,
        [JSON.stringify(["position", WORKER]), LEAD],
      );
    }

    const receiveAsReplacedAt = (before: number, returns: ReceiveMail["returns"]) =>
      world.unopened(async (core, host) => {
        await core.openWorkspace(host.storage, { at: made(core.instant(6_000)) });
        let transactions = 0;
        const storage: Storage = {
          transaction: async (work) => {
            transactions += 1;
            if (transactions === before) {
              await host.storage.transaction(async (tx) => {
                const appended = await core.appendEvents(tx, {
                  stream: bound(WORKER, 2).stream,
                  expectedVersion: 2,
                  recordedAt: made(core.instant(6_000)),
                  events: [bound(WORKER, 2)],
                });
                if (!appended.ok) throw new Error(appended.error.code);
              });
            }
            return host.storage.transaction(work);
          },
        };
        return core.receiveMail(
          { storage },
          { request: { ...receiving(THE_WORKER), returns }, context: sendingAt(6_000, "receive") },
        );
      });

    it("gives the return before the handover refused, with the cursor after it", async () => {
      await returnBetween();

      expect(await receiveAsReplacedAt(3, "given")).toEqual({
        ok: true,
        value: {
          notices: [{ delivery: "id-2", message: "id-1", cursor: GIVEN + 2 }],
          returns: [{ delivery: "r-2", message: "r-1", cursor: GIVEN + 4 }],
          next: GIVEN + 4,
        },
      });
    });

    it("is refused when a later session is bound before its first handover, a return before it or not", async () => {
      await returnBetween();
      // The return moved before the first delivery, as one written before the lead's mail would be keyed.
      await world.exec("UPDATE inbox_returns SET sequence = ? WHERE delivery_id = 'r-2'", [GIVEN + 1]);

      expect(await receiveAsReplacedAt(2, "given")).toEqual({
        ok: false,
        error: { code: "mailbox_session_not_current" },
      });
      expect(await handovers()).toEqual([]);
    });

    it("passing over returns, keeps the cursor at the last delivery handed over, short of the return", async () => {
      await returnBetween();

      expect(await receiveAsReplacedAt(3, "passed_over")).toEqual({
        ok: true,
        value: { notices: [{ delivery: "id-2", message: "id-1", cursor: GIVEN + 2 }], returns: [], next: GIVEN + 2 },
      });
    });
  });

  it("is refused when a later session is bound before its first handover", async () => {
    const answer = await receiveReplacedAt(2);

    expect(answer).toEqual({ ok: false, error: { code: "mailbox_session_not_current" } });
    expect(await handovers()).toEqual([]);
  });

  it("is refused when a later session is bound before its first handover, though its page begins with mail given before", async () => {
    received(await world.receive(receiving(THE_WORKER), sendingAt(5_500, "first")));
    await sent(send({ commandId: command("b") }), "b");

    // The read is the first transaction; id-2 needs no handover, so b-2's is the second.
    const answer = await receiveReplacedAt(2);

    expect(answer).toEqual({ ok: false, error: { code: "mailbox_session_not_current" } });
    expect((await handovers()).map((each) => each.stream.id)).toEqual(["id-2"]);
  });

  it("answers with what it gave, old mail first, when a later session is bound after one of its handovers", async () => {
    received(await world.receive(receiving(THE_WORKER), sendingAt(5_500, "first")));
    await sent(send({ commandId: command("b") }), "b");
    await sent(send({ commandId: command("c") }), "c");

    // The read, then b-2's handover; the later session comes before c-2's.
    const mail = received(await receiveReplacedAt(3));

    expect(deliveries(mail)).toEqual(["id-2", "b-2"]);
    expect(mail.next).toBe(mail.notices[1]?.cursor);
    expect((await handovers()).map((each) => each.stream.id)).toEqual(["id-2", "b-2"]);
  });

  it("throws on a delivery the inbox lists in a mailbox its delivery does not name, a corrupt row", async () => {
    await world.exec("UPDATE inbox SET mailbox = ?, recipient = ?", [
      JSON.stringify(["position", LEAD]),
      JSON.stringify({ kind: "position", position: LEAD }),
    ]);

    await expect(world.receive(receiving(THE_LEAD), sendingAt(6_000, "receive"))).rejects.toThrow(
      "Delivery id-2 is in the inbox of a caller its delivery does not name",
    );
  });
});

describe("fetching", () => {
  it("returns the message's kind, sender, stamp, reference and body to the delivery's recipient", async () => {
    await sent(send({ reference: "https://example.com/pulls/7" }), "id");

    expect(await world.fetch(fetching(THE_WORKER, "id-2"), sendingAt(6_000, "fetch"))).toEqual({
      ok: true,
      value: {
        kind: "direct",
        sender: { kind: "position", position: LEAD, generation: 1 },
        stamp: {
          actedAs: "position",
          topology: "build",
          topologyVersion: 1,
          membership: { role: "lead", team: "payments" },
          grantKind: "direct",
        },
        reference: "https://example.com/pulls/7",
        body: BODY,
      },
    });
  });

  it("has no reference when the message has none", async () => {
    await sent(send(), "id");

    const fetched = await world.fetch(fetching(THE_WORKER, "id-2"), sendingAt(6_000, "fetch"));

    expect(fetched.ok && Object.hasOwn(fetched.value, "reference")).toBe(false);
  });

  it("records the handover of a fetch once, since a second fetch by the same session adds no fact", async () => {
    await sent(send(), "id");

    await world.fetch(fetching(THE_WORKER, "id-2"), sendingAt(6_000, "fetch"));
    await world.fetch(fetching(THE_WORKER, "id-2"), sendingAt(7_000, "again"));

    expect(await handovers()).toEqual([
      { stream: { kind: "delivery", id: "id-2" }, commandId: "fetch-1", payload: { route: "fetch", generation: 1 } },
    ]);
  });

  it("returns a person's message to them, with no generation in the handover", async () => {
    await sent(send({ to: { kind: "person_role", role: "owner" }, kind: "inform" }), "id");

    const fetched = await world.fetch(fetching(ADA, "id-2"), sendingAt(6_000, "fetch"));

    expect(fetched).toMatchObject({ ok: true, value: { kind: "inform", body: BODY } });
    expect((await handovers()).map((each) => each.payload)).toEqual([{ route: "fetch" }]);
  });

  it.each([
    ["another position", "id-2", THE_LEAD],
    ["a person", "id-2", ADA],
    ["anyone, when there is no such delivery", "id-9", THE_WORKER],
  ])("refuses %s as delivery_unknown, appending nothing", async (_name, id, caller) => {
    await sent(send(), "id");
    const log = await world.log();

    expect(await world.fetch(fetching(caller, id), sendingAt(6_000, "fetch"))).toEqual({
      ok: false,
      error: { code: "delivery_unknown" },
    });
    expect(await world.log()).toEqual(log);
  });

  it("refuses an earlier session of the recipient as mailbox_session_not_current", async () => {
    await sent(send(), "id");
    await world.given(bound(WORKER, 2));

    expect(await world.fetch(fetching(THE_WORKER, "id-2"), sendingAt(6_000, "fetch"))).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
    expect(await handovers()).toEqual([]);
  });

  it("throws on a delivery whose message has no body, a corrupt store", async () => {
    await sent(send(), "id");
    await world.exec("DELETE FROM message_bodies", []);

    await expect(world.fetch(fetching(THE_WORKER, "id-2"), sendingAt(6_000, "fetch"))).rejects.toThrow(
      "Message id-1 of delivery id-2 has no body",
    );
  });
});
