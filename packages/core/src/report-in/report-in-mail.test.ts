import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEY } from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import {
  BUILD,
  bound,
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
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey } from "../credential/credential.ts";
import type { EnrolmentCodeIssued } from "../enrolment-code/enrolment-code.ts";
import type { StoredEvent } from "../event/event.ts";
import type { ReturnsRead } from "../mailbox/mailbox.ts";
import type { MailboxCaller } from "../mailbox-caller/mailbox-caller.ts";
import type { SendMessage } from "../message/message.ts";
import type { Result } from "../result/result.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import type { ReportedIn, ReportInError } from "./report-in.ts";

// Given a topology whose worker has mail in several states, from its first
// session, when the worker reports in afresh, then the mail it is given, the
// handovers in the log, and what a retry gives.

let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld({ secrets: new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])) });
  await world.given(
    teamApplied(),
    created(LEAD, "lead"),
    created(WORKER, "worker"),
    firstOwnerBound("ada"),
    bound(LEAD, 1),
    bound(WORKER, 1),
    codeIssued("code-a"),
    codeIssued("code-b"),
  );
});
afterEach(() => world.dispose());

/** How many events the world is given before each test. */
const GIVEN = 8;
const FIRST_SESSION: MailboxCaller = { kind: "position", position: WORKER, generation: 1 };
const SECOND_SESSION: MailboxCaller = { kind: "position", position: WORKER, generation: 2 };

/** A code for the worker, as an owner's issue would have recorded it, lasting well past every call here. */
function codeIssued(id: string): EnrolmentCodeIssued {
  return {
    type: "EnrolmentCodeIssued",
    v: 1,
    stream: { kind: "enrolment-code", id },
    assertedBy: { kind: "person", id: "ada" },
    occurredAt: made(instant(700)),
    commandId: command(`issue-${id}`),
    payload: {
      position: WORKER,
      expiresAt: made(instant(10_000_000)),
      issuedBy: { kind: "person", id: "ada" },
    },
  };
}

/** The text of a code the world's key signed. */
async function codeText(id: string): Promise<string> {
  const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
  return (await key.sign("enrolment_code", id)).reveal();
}

/** The worker reports in with code `code` under command `commandId`, at `at`, taking new ids with `prefix`. */
async function reportIn(
  code: string,
  call: { readonly commandId?: string; readonly at?: number; readonly prefix?: string } = {},
): Promise<Result<ReportedIn, ReportInError>> {
  return world.reportIn(
    { commandId: command(call.commandId ?? "report"), code: await codeText(code) },
    sendingAt(call.at ?? 9_000, call.prefix ?? "r"),
  );
}

function reported(result: Result<ReportedIn, ReportInError>): ReportedIn {
  if (!result.ok) throw new Error(`The report-in was refused: ${result.error.code}`);
  return result.value;
}

/** The lead, in its first session, directs the worker. */
function send(id: string): SendMessage {
  return {
    commandId: command(id),
    topology: BUILD,
    sender: { kind: "position", position: LEAD, generation: 1 },
    to: { kind: "position", position: WORKER },
    kind: "direct",
    body: `Message ${id}`,
  };
}

/** Sends `id` and gives its one delivery's id, which is `${id}-2`. */
async function sent(id: string): Promise<string> {
  const result = await world.send(send(id), sendingAt(5_000, id));
  if (!result.ok) throw new Error(`The send was refused: ${result.error.code}`);
  return `${id}-2`;
}

/** The handovers in the log, as which delivery, by which command, with what. */
async function handovers(): Promise<readonly Pick<StoredEvent, "stream" | "commandId" | "payload">[]> {
  return (await world.log())
    .filter((event) => event.type === "DeliveryHandedOver")
    .map(({ stream, commandId, payload }) => ({ stream, commandId, payload }));
}

const ids = (mail: ReportedIn["mail"]): readonly string[] => mail.notices.map((notice) => notice.delivery);

describe("the mail a session is given when it reports in afresh", () => {
  /**
   * Four messages to the worker, in four states from its first session:
   * `handed` handed over, `receipt` with a receipt ack, `done` processed, and
   * `fresh`, sent after, never handed over.
   */
  async function inFourStates(): Promise<void> {
    for (const id of ["handed", "receipt", "done"]) await sent(id);
    const received = await world.receive(
      { topology: BUILD, caller: FIRST_SESSION, after: 0, returns: "passed_over" },
      sendingAt(6_000, "rx"),
    );
    if (!received.ok || received.value.notices.length !== 3) throw new Error("Expected the first session to receive");
    for (const id of ["receipt-2", "done-2"]) {
      const acked = await world.ackReceipt(
        { commandId: command(`ack-${id}`), topology: BUILD, caller: FIRST_SESSION, delivery: delivery(id) },
        sendingAt(6_500, `ack-${id}`),
      );
      if (!acked.ok) throw new Error(`Expected the receipt of ${id} acked`);
    }
    const processed = await world.ackProcessing(
      {
        commandId: command("done-processed"),
        topology: BUILD,
        caller: FIRST_SESSION,
        delivery: delivery("done-2"),
      },
      sendingAt(6_600, "processed"),
    );
    if (!processed.ok) throw new Error("Expected done-2 processed");
    await sent("fresh");
  }

  it("is every delivery with no processing ack, whatever else it has, in cursor order", async () => {
    await inFourStates();

    const answer = reported(await reportIn("code-a"));

    expect(answer.generation).toBe(2);
    expect(ids(answer.mail)).toEqual(["handed-2", "receipt-2", "fresh-2"]);
    expect(answer.mail.notices[0]).toEqual({ delivery: "handed-2", message: "handed-1", cursor: GIVEN + 2 });
  });

  it("hands each delivery returned over by the route report_in, in the new session, each by a command of its own", async () => {
    await inFourStates();
    const before = (await handovers()).length;

    await reportIn("code-a", { prefix: "r" });

    expect((await handovers()).slice(before)).toEqual([
      {
        stream: { kind: "delivery", id: "handed-2" },
        commandId: "r-1",
        payload: { route: "report_in", generation: 2 },
      },
      {
        stream: { kind: "delivery", id: "receipt-2" },
        commandId: "r-2",
        payload: { route: "report_in", generation: 2 },
      },
      { stream: { kind: "delivery", id: "fresh-2" }, commandId: "r-3", payload: { route: "report_in", generation: 2 } },
    ]);
    const outcomes = (await world.outcomes()).map((row) => [row.command_id, row.command_name]);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        ["r-1", "HandOverDelivery"],
        ["r-2", "HandOverDelivery"],
        ["r-3", "HandOverDelivery"],
      ]),
    );
  });

  it("hands over after the report-in's own command: the binding comes first in the log", async () => {
    await sent("one");

    await reportIn("code-a");

    const types = (await world.log()).slice(GIVEN + 2).map((event) => event.type);
    expect(types).toEqual(["EnrolmentCodeRedeemed", "SessionBound", "DeliveryHandedOver"]);
  });

  it("lets the new session ack receipt, then processing, of mail it was given", async () => {
    await inFourStates();
    reported(await reportIn("code-a"));

    const receipt = await world.ackReceipt(
      { commandId: command("again"), topology: BUILD, caller: SECOND_SESSION, delivery: delivery("receipt-2") },
      sendingAt(9_500, "again"),
    );
    const processing = await world.ackProcessing(
      {
        commandId: command("finish"),
        topology: BUILD,
        caller: SECOND_SESSION,
        delivery: delivery("receipt-2"),
      },
      sendingAt(9_600, "finish"),
    );

    expect([receipt, processing]).toEqual([
      { ok: true, value: undefined },
      { ok: true, value: undefined },
    ]);
  });

  it("gives the mailbox's last cursor as next when nothing more is outstanding, past mail already processed", async () => {
    await inFourStates();
    // A last delivery, processed, after every outstanding one.
    await sent("last");
    await world.receive(
      { topology: BUILD, caller: FIRST_SESSION, after: 0, returns: "passed_over" },
      sendingAt(7_000, "rx2"),
    );
    await world.ackReceipt(
      { commandId: command("ack-last"), topology: BUILD, caller: FIRST_SESSION, delivery: delivery("last-2") },
      sendingAt(7_100, "ack-last"),
    );
    await world.ackProcessing(
      {
        commandId: command("done-last"),
        topology: BUILD,
        caller: FIRST_SESSION,
        delivery: delivery("last-2"),
      },
      sendingAt(7_200, "done-last"),
    );
    const [last] = (await world.inbox({ kind: "position", position: WORKER })).entries.slice(-1);

    const answer = reported(await reportIn("code-a"));

    expect(ids(answer.mail)).toEqual(["handed-2", "receipt-2", "fresh-2"]);
    expect(last?.delivery).toBe("last-2");
    expect(answer.mail).toMatchObject({ next: last?.cursor, more: false });
  });

  it("is nothing, with next 0 and no more, for an empty mailbox, and appends no handover", async () => {
    const answer = reported(await reportIn("code-a"));

    expect(answer.mail).toEqual({ notices: [], next: 0, more: false });
    expect(await handovers()).toEqual([]);
  });

  it("is nothing, with the last cursor as next, when every delivery was processed", async () => {
    await sent("only");
    await world.receive(
      { topology: BUILD, caller: FIRST_SESSION, after: 0, returns: "passed_over" },
      sendingAt(6_000, "rx"),
    );
    await world.ackReceipt(
      { commandId: command("ack"), topology: BUILD, caller: FIRST_SESSION, delivery: delivery("only-2") },
      sendingAt(6_100, "ack"),
    );
    await world.ackProcessing(
      {
        commandId: command("done"),
        topology: BUILD,
        caller: FIRST_SESSION,
        delivery: delivery("only-2"),
      },
      sendingAt(6_200, "done"),
    );
    const before = (await handovers()).length;

    const answer = reported(await reportIn("code-a"));

    expect(answer.mail).toEqual({ notices: [], next: GIVEN + 2, more: false });
    expect(await handovers()).toHaveLength(before);
  });

  it("leaves out another position's mail", async () => {
    await world.send(
      { ...send("to-lead"), sender: FIRST_SESSION, to: { kind: "position", position: LEAD }, kind: "inform" },
      sendingAt(5_000, "to-lead"),
    );
    await sent("mine");

    const answer = reported(await reportIn("code-a"));

    expect(ids(answer.mail)).toEqual(["mine-2"]);
  });
});

describe("a report-in with more outstanding mail than a page", () => {
  /** `count` deliveries to the worker, in the log and the inbox. */
  async function outstanding(count: number): Promise<void> {
    await world.given(
      ...Array.from({ length: count }, (_, index) =>
        deliveryCreated(`d-${index + 1}`, { kind: "position", position: WORKER }),
      ),
    );
    // Given events reach no projector; the next call's opening rebuilds the inbox.
    await world.unopened((_core, host) =>
      host.storage.transaction((tx) => tx.exec("DELETE FROM projector_versions WHERE projector = 'inbox'", [])),
    );
  }

  it("hands over all 100 of 100, and says no more waits", async () => {
    await outstanding(100);

    const { mail } = reported(await reportIn("code-a"));

    expect(mail.notices).toHaveLength(100);
    expect(mail).toMatchObject({ next: GIVEN + 100, more: false });
    expect(await handovers()).toHaveLength(100);
  }, 30_000);

  it("hands over the first 100 of 101 alone, says more waits, and a receive from next returns the 101st", async () => {
    await outstanding(101);

    const { mail } = reported(await reportIn("code-a"));

    expect(mail.notices).toHaveLength(100);
    expect(mail.notices.at(-1)?.delivery).toBe("d-100");
    expect(mail).toMatchObject({ next: GIVEN + 100, more: true });
    expect(await handovers()).toHaveLength(100);
    const rest = await world.receive(
      { topology: BUILD, caller: SECOND_SESSION, after: mail.next, returns: "passed_over" },
      sendingAt(9_500, "rest"),
    );
    expect(rest.ok && rest.value.notices.map((notice) => notice.delivery)).toEqual(["d-101"]);
  }, 30_000);
});

describe("retrying a report-in", () => {
  it("returns the mail outstanding at the retry, handed over again by new commands, not what the first call returned", async () => {
    await sent("a");
    await sent("b");
    const first = reported(await reportIn("code-a", { at: 9_000, prefix: "first" }));
    await world.ackReceipt(
      { commandId: command("ack-a"), topology: BUILD, caller: SECOND_SESSION, delivery: delivery("a-2") },
      sendingAt(9_100, "ack-a"),
    );
    await world.ackProcessing(
      {
        commandId: command("done-a"),
        topology: BUILD,
        caller: SECOND_SESSION,
        delivery: delivery("a-2"),
      },
      sendingAt(9_200, "done-a"),
    );
    await sent("c");
    const before = (await handovers()).length;

    const again = reported(await reportIn("code-a", { at: 9_300, prefix: "again" }));

    expect(ids(first.mail)).toEqual(["a-2", "b-2"]);
    expect(ids(again.mail)).toEqual(["b-2", "c-2"]);
    expect((await handovers()).slice(before)).toEqual([
      { stream: { kind: "delivery", id: "b-2" }, commandId: "again-1", payload: { route: "report_in", generation: 2 } },
      { stream: { kind: "delivery", id: "c-2" }, commandId: "again-2", payload: { route: "report_in", generation: 2 } },
    ]);
    expect(again.generation).toBe(first.generation);
    expect(again.token.reveal()).toBe(first.token.reveal());
  });

  it("gives a mailbox token computed from the retry's time, not the first call's", async () => {
    const first = reported(await reportIn("code-a", { at: 9_000, prefix: "first" }));

    const again = reported(await reportIn("code-a", { at: 20_000, prefix: "again" }));

    expect(first.mailboxToken.validUntil).toBe(9_000 + 3_600_000);
    expect(again.mailboxToken.validUntil).toBe(20_000 + 3_600_000);
    expect(again.mailboxToken.text.reveal()).not.toBe(first.mailboxToken.text.reveal());
    expect(await world.checkMailboxToken(again.mailboxToken.text.reveal(), made(instant(20_000 + 3_600_000)))).toEqual({
      ok: true,
      value: { kind: "mailbox_token", position: WORKER, generation: 2 },
    });
  });

  it("gives no mail, says more waits, and hands nothing over, once a later report-in replaced its session", async () => {
    await sent("a");
    reported(await reportIn("code-a", { commandId: "first", prefix: "first" }));
    reported(await reportIn("code-b", { commandId: "second", prefix: "second" }));
    const before = (await handovers()).length;

    const again = reported(await reportIn("code-a", { commandId: "first", prefix: "again" }));

    expect(again.generation).toBe(2);
    expect(again.mail).toEqual({ notices: [], next: 0, more: true });
    expect(await handovers()).toHaveLength(before);
    expect(await world.authenticate(again.token.reveal())).toEqual({ ok: false, error: { code: "session_replaced" } });
  });
});

describe("a session replaced while its report-in hands over", () => {
  /**
   * Reports in with code-a, with a third binding of the worker appended
   * before the report-in's `before`th transaction: the first is its reading
   * of the code's position, the second its command, the third its reading
   * of the position, the fourth the mail's, and each handover one more.
   * `returns` says whether the report-in reads returns, given each time.
   */
  function reportInReplacedAt(replacing: {
    readonly before: number;
    readonly text: string;
    readonly returns: ReturnsRead;
  }) {
    const { before, text, returns } = replacing;
    return world.unopened(async (core, host) => {
      await core.openWorkspace(host.storage, { at: made(core.instant(9_000)) });
      let transactions = 0;
      const storage: Storage = {
        transaction: async (work) => {
          transactions += 1;
          if (transactions === before) {
            await host.storage.transaction(async (tx) => {
              const appended = await core.appendEvents(tx, {
                stream: { kind: "position", id: WORKER },
                expectedVersion: 3,
                recordedAt: made(core.instant(9_000)),
                events: [bound(WORKER, 3)],
              });
              if (!appended.ok) throw new Error(appended.error.code);
            });
          }
          return host.storage.transaction(work);
        },
      };
      return core.reportIn(
        { storage, secrets: host.secrets },
        {
          command: { commandId: command("report"), code: new core.Secret(text) },
          context: sendingAt(9_000, "r"),
          returns,
        },
      );
    });
  }

  it("returns what it handed over before, with the cursor after the last, and says more waits", async () => {
    await sent("a");
    await sent("b");

    const answer = reported(
      await reportInReplacedAt({ before: 6, text: await codeText("code-a"), returns: "passed_over" }),
    );

    expect(answer.mail).toEqual({
      notices: [{ delivery: "a-2", message: "a-1", cursor: GIVEN + 2 }],
      next: GIVEN + 2,
      more: true,
    });
    expect((await handovers()).map((each) => each.stream.id)).toEqual(["a-2"]);
  });

  it.each([
    { replacedAt: 6, notices: [{ delivery: "a-2", message: "a-1", cursor: GIVEN + 2 }], next: GIVEN + 2 },
    { replacedAt: 5, notices: [], next: 0 },
  ])(
    "lists the mailbox's returns beside what it handed over, when it reads them, replaced at $replacedAt",
    async ({ replacedAt, notices, next }) => {
      await sent("a");
      await sent("b");
      await world.exec(
        "INSERT INTO inbox_returns (sequence, delivery_id, mailbox, message_id, recipient, sender, kind, reason, returned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          GIVEN + 10,
          "r-2",
          JSON.stringify(["position", WORKER]),
          "r-1",
          LEAD,
          JSON.stringify(FIRST_SESSION),
          "direct",
          "hand_over",
          8_000,
        ],
      );

      const answer = reported(
        await reportInReplacedAt({ before: replacedAt, text: await codeText("code-a"), returns: "given" }),
      );

      expect(answer.mail).toEqual({
        notices,
        next,
        more: true,
        returns: [{ delivery: "r-2", message: "r-1", cursor: GIVEN + 10 }],
        moreReturns: false,
      });
    },
  );

  it("returns no mail, with next 0, when replaced before its first handover", async () => {
    await sent("a");

    const answer = reported(
      await reportInReplacedAt({ before: 5, text: await codeText("code-a"), returns: "passed_over" }),
    );

    expect(answer.mail).toEqual({ notices: [], next: 0, more: true });
    expect(await handovers()).toEqual([]);
  });
});

describe("a corrupt inbox", () => {
  it("throws at report-in on a delivery the inbox lists in a mailbox its delivery does not name", async () => {
    await world.send(
      { ...send("to-lead"), sender: FIRST_SESSION, to: { kind: "position", position: LEAD }, kind: "inform" },
      sendingAt(5_000, "to-lead"),
    );
    await world.exec("UPDATE inbox SET mailbox = ?, recipient = ?", [
      JSON.stringify(["position", WORKER]),
      JSON.stringify({ kind: "position", position: WORKER }),
    ]);

    await expect(reportIn("code-a")).rejects.toThrow(
      "Delivery to-lead-2 is in the inbox of a caller its delivery does not name",
    );
  });
});
