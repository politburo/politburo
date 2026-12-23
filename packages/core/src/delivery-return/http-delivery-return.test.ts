import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { DeliveryState } from "../delivery/delivery.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { receivedAnswer, sentAnswer } from "../http-operations/http-operations.ts";
import { INBOX_PAGE_MAX } from "../inbox/inbox.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Storage } from "../storage/storage.ts";
import { topologyName } from "../topology-document/topology-names.ts";

// Given a worker whose position drains, with mail from its lead and an owner
// that no session collected, mail it fetched and never acked, and mail it
// acked receipt of, when its drain ends by its hand-over or by an owner, then
// the mail no session acked receipt of goes back to its senders with the
// reason the drain ended by, and the mail it acked stays where it is (#259).

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  ({ lead, worker } = await drainingWorker(world));
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const asSession = (session: ReportedSession) => ({ authorization: `Bearer ${session.token}` });

/** Mail to the worker, each delivery in a state of its own, named by that state. */
type Mail = {
  readonly untouched: string;
  readonly fetched: string;
  readonly acked: string;
  readonly fromOwner: string;
};

async function send(id: string, caller: Readonly<Record<string, string>>): Promise<string> {
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        {
          commandId: id,
          topology: "build",
          to: { kind: "position", position: worker.position },
          kind: "direct",
          body: id,
        },
        caller,
      ),
    ),
  );
  const [delivery] = sent.deliveries;
  if (delivery === undefined) throw new Error("The send made no delivery");
  return delivery;
}

async function mailToWorker(): Promise<Mail> {
  const untouched = await send("untouched", asSession(lead));
  const fetched = await send("fetched", asSession(lead));
  const acked = await send("acked", asSession(lead));
  const fromOwner = await send("from-owner", ADA);
  for (const delivery of [fetched, acked]) {
    expect(await world.post("fetch", { topology: "build", delivery }, asSession(worker))).toMatchObject({
      status: 200,
    });
  }
  expect(
    await world.post("ack_receipt", { commandId: "receipt", topology: "build", delivery: acked }, asSession(worker)),
  ).toMatchObject({ status: 200 });
  return { untouched, fetched, acked, fromOwner };
}

async function stateOf(delivery: string): Promise<DeliveryState> {
  return world.core((core, host) =>
    host.storage.transaction(
      async (tx) => (await core.load(tx, core.Delivery, made(deliveryId(delivery)))).model.state,
    ),
  );
}

async function returned(mail: Mail): Promise<Readonly<Record<keyof Mail, string>>> {
  const reasonOf = async (delivery: string): Promise<string> => {
    const state = await stateOf(delivery);
    return state.status === "returned" ? `returned: ${state.reason}` : state.status;
  };
  return {
    untouched: await reasonOf(mail.untouched),
    fetched: await reasonOf(mail.fetched),
    acked: await reasonOf(mail.acked),
    fromOwner: await reasonOf(mail.fromOwner),
  };
}

async function outstandingOfWorker(): Promise<readonly string[]> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const mailbox = { kind: "position", position: made(positionId(worker.position)) } as const;
      const page = await core.readOutstanding(tx, { mailbox, after: 0, limit: 100 });
      return page.entries.map((entry) => entry.delivery);
    }),
  );
}

const ending = { commandId: "end", topology: "build", position: "" };
const endDrain = () => world.post("end_drain", { ...ending, position: worker.position }, ADA);

describe("the end of a drain", () => {
  it("by the session's hand-over returns the mail no session acked receipt of, as handed over", async () => {
    const mail = await mailToWorker();

    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject({ status: 200 });

    expect(await returned(mail)).toEqual({
      untouched: "returned: hand_over",
      fetched: "returned: hand_over",
      acked: "receipt_acked",
      fromOwner: "returned: hand_over",
    });
    expect(await outstandingOfWorker()).toEqual([mail.acked]);
  });

  it("by an owner returns the same mail, as ended by an owner", async () => {
    const mail = await mailToWorker();

    expect(await endDrain()).toMatchObject({ status: 200 });

    expect(await returned(mail)).toEqual({
      untouched: "returned: owner_ended",
      fetched: "returned: owner_ended",
      acked: "receipt_acked",
      fromOwner: "returned: owner_ended",
    });
  });

  it("returns nothing while the position drains", async () => {
    const mail = await mailToWorker();

    expect(await returned(mail)).toEqual({
      untouched: "created",
      fetched: "handed_over",
      acked: "receipt_acked",
      fromOwner: "created",
    });
  });

  it("returns each delivery once, run again or ended again", async () => {
    const mail = await mailToWorker();
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));
    const log = await world.log();

    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject({ status: 409 });
    expect(await endDrain()).toMatchObject({ status: 409, body: { error: { code: "position_retired" } } });

    expect(await world.log()).toEqual(log);
    expect((await returned(mail)).untouched).toBe("returned: hand_over");
  });
});

// The owners' condition on part 2 of #259, which lands before anything shows
// a return: the senders' mailboxes answer a receive, and the inbox, which
// receives from 0, as they did before the returns, and the returns hold no
// cursor back, so mail that comes after them is received from the cursor
// the last receive gave.
describe("the senders' mailboxes, while nothing shows a return", () => {
  async function sendToLead(id: string): Promise<string> {
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: id,
            topology: "build",
            to: { kind: "position", position: lead.position },
            kind: "direct",
            body: id,
          },
          ADA,
        ),
      ),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");
    return delivery;
  }

  const receive = (caller: Readonly<Record<string, string>>, after: number) =>
    world.post("receive", { topology: "build", after }, caller);

  it("answer a receive and an inbox as before the returns, and hold no cursor back", async () => {
    const earlier = await sendToLead("to-lead");
    await mailToWorker();
    const inboxBefore = await receive(asSession(lead), 0);
    const { next } = receivedAnswer.parse(resultOf(inboxBefore));
    const fromNextBefore = await receive(asSession(lead), next);
    const ownersBefore = await receive(ADA, 0);
    expect(inboxBefore).toMatchObject({ status: 200, body: { result: { notices: [{ delivery: earlier }] } } });

    expect(await endDrain()).toMatchObject({ status: 200 });
    expect(await outstandingOfWorker()).toHaveLength(1);

    expect(await receive(asSession(lead), 0)).toEqual(inboxBefore);
    expect(await receive(asSession(lead), next)).toEqual(fromNextBefore);
    expect(await receive(ADA, 0)).toEqual(ownersBefore);
    const later = await sendToLead("to-lead-later");
    expect(receivedAnswer.parse(resultOf(await receive(asSession(lead), next))).notices).toMatchObject([
      { delivery: later },
    ]);
  });
});

describe("a drain's end whose mail another end returned first", () => {
  // The hand-over's command is the first transaction, the read of the mailbox
  // the second and the first return the third: an owner's end between the read
  // and that return, refused as the position is retired, returns the mail
  // first, with the hand-over's reason, and the hand-over passes over each
  // delivery it read.
  it("returns each delivery once, as handed over, and the hand-over still answers", async () => {
    const mail = await mailToWorker();

    const handedOver = await world.core((core, host, context) => {
      let count = 0;
      const storage: Storage = {
        transaction: async (work) => {
          count += 1;
          if (count === 3) {
            const ended = await core.endDrain(host, {
              command: {
                commandId: command("end-between"),
                topology: made(topologyName("build")),
                position: made(positionId(worker.position)),
                endedBy: { kind: "person", id: "ada" },
              },
              context,
            });
            expect(ended).toMatchObject({ ok: false, error: { code: "position_retired" } });
          }
          return host.storage.transaction(work);
        },
      };
      return core.handOver(
        { ...host, storage },
        {
          command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
          context,
        },
      );
    });

    expect(handedOver).toMatchObject({ ok: true, value: { retiredIn: 2 } });
    expect(await returned(mail)).toEqual({
      untouched: "returned: hand_over",
      fetched: "returned: hand_over",
      acked: "receipt_acked",
      fromOwner: "returned: hand_over",
    });
    const returns = (await world.log()).filter((event) => event.type === "DeliveryReturned");
    expect(returns.map((event) => event.stream.id).sort()).toEqual(
      [mail.untouched, mail.fetched, mail.fromOwner].sort(),
    );
  });
});

describe("a drain's end over a page of uncollected mail or more", () => {
  // At the bound, the second read of the mailbox finds nothing; one past it, the one delivery left.
  it.each([
    { count: INBOX_PAGE_MAX, at: "a page" },
    { count: INBOX_PAGE_MAX + 1, at: "one past a page" },
  ])("returns all of it, $at", { timeout: 60_000 }, async ({ count }) => {
    const sent: string[] = [];
    for (let each = 0; each < count; each += 1) sent.push(await send(`mail-${each}`, asSession(lead)));

    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));

    // One call at a time: two at once lock the workspace's file.
    const states: string[] = [];
    for (const delivery of sent) states.push((await stateOf(delivery)).status);
    expect(states.filter((status) => status !== "returned")).toEqual([]);
    expect(await outstandingOfWorker()).toEqual([]);
  });
});

describe("a drain's end whose returns were cut off", () => {
  /** A storage that fails the transaction at `index`, counted from 0, as a restart between two would. */
  function failingAt(storage: Storage, index: number): Storage {
    let count = 0;
    return {
      transaction: (work) => {
        const at = count;
        count += 1;
        return at === index ? Promise.reject(new Error("Cut off")) : storage.transaction(work);
      },
    };
  }

  // The hand-over without the boundary, which stops a retired session's
  // token before the operation.
  function handOverDirect(storage: (host: Storage) => Storage) {
    return world.core((core, host, context) =>
      core.handOver(
        { ...host, storage: storage(host.storage) },
        {
          command: { commandId: command("hand-over"), position: made(positionId(worker.position)), generation: 1 },
          context,
        },
      ),
    );
  }

  // The hand-over's command is the first transaction, and the read of the
  // mailbox the second: cut off there, the position retires with its mail
  // not yet returned.
  async function handOverCutOff(): Promise<void> {
    await expect(handOverDirect((storage) => failingAt(storage, 1))).rejects.toThrow("Cut off");
  }

  it("leaves the position retired and the mail where it was", async () => {
    const mail = await mailToWorker();

    await handOverCutOff();

    expect((await returned(mail)).untouched).toBe("created");
  });

  it("is finished by the hand-over run again past its token's check, which replays its answer", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await handOverDirect((storage) => storage)).toMatchObject({ ok: true, value: { retiredIn: 2 } });

    expect((await returned(mail)).untouched).toBe("returned: hand_over");
  });

  it("by an owner is finished by a hand-over its token's check let past, which is refused, with the owner's reason", async () => {
    const mail = await mailToWorker();
    // The owner's end, as the hand-over's: its command is the first transaction, and the read of the mailbox the second.
    await expect(
      world.core((core, host, context) =>
        core.endDrain(
          { ...host, storage: failingAt(host.storage, 1) },
          {
            command: {
              commandId: command("end"),
              topology: made(topologyName("build")),
              position: made(positionId(worker.position)),
              endedBy: { kind: "person", id: "ada" },
            },
            context,
          },
        ),
      ),
    ).rejects.toThrow("Cut off");
    expect((await returned(mail)).untouched).toBe("created");

    expect(await handOverDirect((storage) => storage)).toMatchObject({
      ok: false,
      error: { code: "session_position_retired" },
    });

    expect((await returned(mail)).untouched).toBe("returned: owner_ended");
  });

  it("is left by the hand-over run again over HTTP, whose token's check refuses it before the operation", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject({
      status: 409,
      body: { error: { code: "session_position_retired" } },
    });

    expect((await returned(mail)).untouched).toBe("created");
  });

  it("waits in the retired mailbox until an owner ends the drain", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await outstandingOfWorker()).toEqual([mail.untouched, mail.fetched, mail.acked, mail.fromOwner]);
  });

  it("is finished by an owner's end once, and an end again returns nothing more", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await endDrain()).toMatchObject({ status: 409, body: { error: { code: "position_retired" } } });
    const log = await world.log();
    const returns = log.filter((event) => event.type === "DeliveryReturned");
    expect(returns.map((event) => event.stream.id).sort()).toEqual(
      [mail.untouched, mail.fetched, mail.fromOwner].sort(),
    );

    expect(
      await world.post("end_drain", { ...ending, commandId: "end-again", position: worker.position }, ADA),
    ).toMatchObject({
      status: 409,
      body: { error: { code: "position_retired" } },
    });

    expect(await world.log()).toEqual(log);
    expect(await outstandingOfWorker()).toEqual([mail.acked]);
  });

  it("is finished by an owner's end, which is refused, with the reason the hand-over gave", async () => {
    const mail = await mailToWorker();
    await handOverCutOff();

    expect(await endDrain()).toMatchObject({ status: 409, body: { error: { code: "position_retired" } } });

    expect(await returned(mail)).toEqual({
      untouched: "returned: hand_over",
      fetched: "returned: hand_over",
      acked: "receipt_acked",
      fromOwner: "returned: hand_over",
    });
  });
});
