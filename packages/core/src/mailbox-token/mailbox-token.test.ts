import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEY } from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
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
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey, type CredentialKind } from "../credential/credential.ts";
import type { EnrolmentCodeIssued } from "../enrolment-code/enrolment-code.ts";
import type { MailboxTokenCaller } from "../mailbox-caller/mailbox-caller.ts";
import type { ReportedIn } from "../report-in/report-in.ts";
import { type Instant, instant } from "../time/time.ts";
import { MAILBOX_TOKEN_LIFETIME, mailboxTokenSubject } from "./mailbox-token.ts";

// Given a topology whose worker reported in, when a mailbox token is issued,
// checked or used, then the listener it makes, the error, or what receive
// gives it.

let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld({ secrets: new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])) });
  await world.given(
    teamApplied(),
    created(LEAD, "lead"),
    created(WORKER, "worker"),
    firstOwnerBound("ada"),
    bound(LEAD, 1),
    codeIssued("code-a"),
    codeIssued("code-b"),
  );
});
afterEach(() => world.dispose());

const REPORTED_AT = 9_000;
const HOUR = 3_600_000;
const VALID_UNTIL = REPORTED_AT + HOUR;
const INVALID = { ok: false, error: { code: "mailbox_token_invalid" } };
const REPLACED = { ok: false, error: { code: "session_replaced" } };

function codeIssued(id: string): EnrolmentCodeIssued {
  return {
    type: "EnrolmentCodeIssued",
    v: 1,
    stream: { kind: "enrolment-code", id },
    assertedBy: { kind: "person", id: "ada" },
    occurredAt: made(instant(700)),
    commandId: command(`issue-${id}`),
    payload: { position: WORKER, expiresAt: made(instant(10_000_000)), issuedBy: { kind: "person", id: "ada" } },
  };
}

async function signed(kind: CredentialKind, subject: string, key = KEY): Promise<string> {
  const credentialKey = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, key]])));
  return (await credentialKey.sign(kind, subject)).reveal();
}

/** The worker reports in with `code` under command `commandId`. */
async function reportIn(code: string, commandId = `report-${code}`, at = REPORTED_AT): Promise<ReportedIn> {
  const result = await world.reportIn(
    { commandId: command(commandId), code: await signed("enrolment_code", code) },
    sendingAt(at, commandId),
  );
  if (!result.ok) throw new Error(`The report-in was refused: ${result.error.code}`);
  return result.value;
}

const at = (milliseconds: number): Instant => made(instant(milliseconds));

const LISTENER: MailboxTokenCaller = { kind: "mailbox_token", position: WORKER, generation: 1 };

describe("the mailbox token a report-in gives", () => {
  it("is the position's id, the generation and its last valid instant, an hour on, with an HMAC as a mailbox token", async () => {
    const { mailboxToken } = await reportIn("code-a");

    expect(String(mailboxToken.text)).toBe("redacted");
    expect(mailboxToken.validUntil).toBe(VALID_UNTIL);
    expect(MAILBOX_TOKEN_LIFETIME).toBe(HOUR);
    expect(mailboxToken.text.reveal()).toBe(await signed("mailbox_token", `position-2.1.${VALID_UNTIL}`));
    // Not a session token's code over the same subject: the kind is covered.
    expect(mailboxToken.text.reveal()).not.toBe(await signed("session_token", `position-2.1.${VALID_UNTIL}`));
  });

  it("makes a listener of the position, in the generation of the binding", async () => {
    const { mailboxToken } = await reportIn("code-a");

    expect(await world.checkMailboxToken(mailboxToken.text.reveal(), at(REPORTED_AT))).toEqual({
      ok: true,
      value: LISTENER,
    });
  });

  it("is stored nowhere: no part of its text is in any table", async () => {
    const { mailboxToken } = await reportIn("code-a");
    const text = mailboxToken.text.reveal();
    const code = text.slice(text.lastIndexOf(".") + 1);

    const values = await world.everyValue();

    // The search can find what it looks for: the binding's code id is stored.
    expect(values.some((value) => typeof value === "string" && value.includes("code-a"))).toBe(true);
    for (const secret of [text, code, code.slice(0, 16), code.slice(-16)]) {
      expect(values.filter((value) => typeof value === "string" && value.includes(secret))).toEqual([]);
    }
  });
});

describe("the lifetime of a mailbox token", () => {
  it("is accepted at its last valid instant, exactly an hour after it was issued", async () => {
    const { mailboxToken } = await reportIn("code-a");

    expect(await world.checkMailboxToken(mailboxToken.text.reveal(), at(VALID_UNTIL))).toEqual({
      ok: true,
      value: LISTENER,
    });
  });

  it("is refused as mailbox_token_invalid a millisecond past it", async () => {
    const { mailboxToken } = await reportIn("code-a");

    expect(await world.checkMailboxToken(mailboxToken.text.reveal(), at(VALID_UNTIL + 1))).toEqual(INVALID);
  });
});

describe("a mailbox token of a replaced session", () => {
  it("is refused as session_replaced once a later report-in binds the position", async () => {
    const first = await reportIn("code-a");
    const second = await reportIn("code-b");

    expect(await world.checkMailboxToken(first.mailboxToken.text.reveal(), at(REPORTED_AT))).toEqual(REPLACED);
    expect(await world.checkMailboxToken(second.mailboxToken.text.reveal(), at(REPORTED_AT))).toEqual({
      ok: true,
      value: { ...LISTENER, generation: 2 },
    });
  });

  it("is refused as mailbox_token_invalid once also past its last valid instant: an expired token is no token", async () => {
    const first = await reportIn("code-a");
    await reportIn("code-b");

    expect(await world.checkMailboxToken(first.mailboxToken.text.reveal(), at(VALID_UNTIL + 1))).toEqual(INVALID);
  });
});

describe("a mailbox token that does not speak for a listener", () => {
  it("is refused when malformed, tampered with, or made with another key", async () => {
    const { mailboxToken } = await reportIn("code-a");
    const text = mailboxToken.text.reveal();
    const last = text.at(-1) === "0" ? "1" : "0";

    expect([
      await world.checkMailboxToken("not a token", at(REPORTED_AT)),
      await world.checkMailboxToken(`${text.slice(0, -1)}${last}`, at(REPORTED_AT)),
      await world.checkMailboxToken(
        await signed("mailbox_token", `position-2.1.${VALID_UNTIL}`, "another-key-also-32-bytes-long!!"),
        at(REPORTED_AT),
      ),
    ]).toEqual([INVALID, INVALID, INVALID]);
  });

  it("is refused when it is a session token or an enrolment code, whatever its subject", async () => {
    const { token } = await reportIn("code-a");

    expect([
      await world.checkMailboxToken(token.reveal(), at(REPORTED_AT)),
      await world.checkMailboxToken(await signed("session_token", `position-2.1.${VALID_UNTIL}`), at(REPORTED_AT)),
      await world.checkMailboxToken(await signed("enrolment_code", `position-2.1.${VALID_UNTIL}`), at(REPORTED_AT)),
    ]).toEqual([INVALID, INVALID, INVALID]);
  });

  it("is refused for a position never created, one never bound, and a generation not yet bound", async () => {
    await reportIn("code-a");

    expect([
      await world.checkMailboxToken(await signed("mailbox_token", `position-9.1.${VALID_UNTIL}`), at(REPORTED_AT)),
      await world.checkMailboxToken(await signed("mailbox_token", `position-1.2.${VALID_UNTIL}`), at(REPORTED_AT)),
      await world.checkMailboxToken(await signed("mailbox_token", `position-2.2.${VALID_UNTIL}`), at(REPORTED_AT)),
    ]).toEqual([INVALID, INVALID, INVALID]);
  });

  it("is refused for a position created but never bound", async () => {
    const unbound = messageWorld({ secrets: new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])) });
    try {
      await unbound.given(teamApplied(), created(LEAD, "lead"), created(WORKER, "worker"));

      expect(
        await unbound.checkMailboxToken(await signed("mailbox_token", `position-2.1.${VALID_UNTIL}`), at(REPORTED_AT)),
      ).toEqual(INVALID);
    } finally {
      unbound.dispose();
    }
  });

  it("throws, naming the secret, when the host holds no credential key", async () => {
    const bare = messageWorld();
    try {
      await expect(bare.checkMailboxToken("position-2.1.1.00", at(REPORTED_AT))).rejects.toThrow(
        /The host holds no secret named credential_key/,
      );
    } finally {
      bare.dispose();
    }
  });
});

describe("issuing a mailbox token for a session token", () => {
  it("gives a new token valid for an hour from the call, for the session the token speaks for", async () => {
    const { token } = await reportIn("code-a");

    const issued = await world.issueMailboxToken(token.reveal(), at(50_000));

    if (!issued.ok) throw new Error(`Expected a token, got ${issued.error.code}`);
    expect(issued.value.validUntil).toBe(50_000 + HOUR);
    expect(issued.value.text.reveal()).toBe(await signed("mailbox_token", `position-2.1.${50_000 + HOUR}`));
    expect(await world.checkMailboxToken(issued.value.text.reveal(), at(50_000 + HOUR))).toEqual({
      ok: true,
      value: LISTENER,
    });
  });

  it("refuses a replaced session's token as session_replaced", async () => {
    const first = await reportIn("code-a");
    await reportIn("code-b");

    expect(await world.issueMailboxToken(first.token.reveal(), at(50_000))).toEqual(REPLACED);
  });

  it("refuses any other wrong token as session_token_invalid, a mailbox token among them", async () => {
    const { mailboxToken } = await reportIn("code-a");

    expect([
      await world.issueMailboxToken("not a token", at(50_000)),
      await world.issueMailboxToken(mailboxToken.text.reveal(), at(50_000)),
    ]).toEqual([
      { ok: false, error: { code: "session_token_invalid" } },
      { ok: false, error: { code: "session_token_invalid" } },
    ]);
  });

  it("stores nothing", async () => {
    const { token } = await reportIn("code-a");
    const before = await world.everyValue();

    await world.issueMailboxToken(token.reveal(), at(50_000));

    expect(await world.everyValue()).toEqual(before);
  });
});

describe("what a listener may do", () => {
  async function mailForTheWorker(id: string): Promise<void> {
    const sent = await world.send(
      {
        commandId: command(id),
        topology: BUILD,
        sender: { kind: "position", position: LEAD, generation: 1 },
        to: { kind: "position", position: WORKER },
        kind: "direct",
        body: "Ship it.",
      },
      sendingAt(5_000, id),
    );
    if (!sent.ok) throw new Error(`The send was refused: ${sent.error.code}`);
  }

  it("receives its position's mail, handed over in the session its token proved", async () => {
    const { mailboxToken } = await reportIn("code-a");
    await mailForTheWorker("a");
    const checked = await world.checkMailboxToken(mailboxToken.text.reveal(), at(REPORTED_AT));
    if (!checked.ok) throw new Error(`Expected a listener, got ${checked.error.code}`);

    const received = await world.receive(
      { topology: BUILD, caller: checked.value, after: 0, returns: "passed_over" },
      sendingAt(9_500, "rx"),
    );

    expect(received.ok && received.value.notices.map((notice) => notice.delivery)).toEqual(["a-2"]);
    const [handover] = (await world.log()).filter((event) => event.type === "DeliveryHandedOver");
    expect(handover?.payload).toEqual({ route: "receive", generation: 1 });
  });

  it("receives no other position's mail: its receive reads its own mailbox, and a token naming another is refused", async () => {
    const { mailboxToken } = await reportIn("code-a");
    await world.send(
      {
        commandId: command("to-lead"),
        topology: BUILD,
        sender: { kind: "position", position: WORKER, generation: 1 },
        to: { kind: "position", position: LEAD },
        kind: "inform",
        body: "Done.",
      },
      sendingAt(9_100, "to-lead"),
    );

    const received = await world.receive(
      { topology: BUILD, caller: LISTENER, after: 0, returns: "passed_over" },
      sendingAt(9_500, "rx"),
    );
    const text = mailboxToken.text.reveal();

    expect(received).toEqual({ ok: true, value: { notices: [], returns: [], next: 0 } });
    expect(await world.checkMailboxToken(text.replace("position-2.", "position-1."), at(REPORTED_AT))).toEqual(INVALID);
  });

  it("is refused at receive as mailbox_session_not_current once a later session holds the position", async () => {
    await reportIn("code-a");
    await reportIn("code-b");

    expect(
      await world.receive(
        { topology: BUILD, caller: LISTENER, after: 0, returns: "passed_over" },
        sendingAt(9_500, "rx"),
      ),
    ).toEqual({
      ok: false,
      error: { code: "mailbox_session_not_current" },
    });
  });

  it("cannot fetch, ack or send: none compiles, and each throws at run time", async () => {
    await reportIn("code-a");
    await mailForTheWorker("a");
    await world.receive(
      { topology: BUILD, caller: LISTENER, after: 0, returns: "passed_over" },
      sendingAt(9_500, "rx"),
    );
    const before = (await world.log()).length;

    await expect(
      // @ts-expect-error a listener cannot fetch
      world.fetch({ topology: BUILD, caller: LISTENER, delivery: delivery("a-2") }, sendingAt(9_600, "f")),
    ).rejects.toThrow(/Unreachable/);
    await expect(
      world.ackReceipt(
        // @ts-expect-error a listener cannot ack
        { commandId: command("ack"), topology: BUILD, caller: LISTENER, delivery: delivery("a-2") },
        sendingAt(9_700, "ack"),
      ),
    ).rejects.toThrow(/Unreachable/);
    await expect(
      world.ackProcessing(
        {
          commandId: command("done"),
          topology: BUILD,
          // @ts-expect-error a listener cannot ack
          caller: LISTENER,
          delivery: delivery("a-2"),
          outcome: "finished",
        },
        sendingAt(9_800, "done"),
      ),
    ).rejects.toThrow(/Unreachable/);
    await expect(
      world.send(
        {
          commandId: command("send"),
          topology: BUILD,
          // @ts-expect-error a listener cannot send
          sender: LISTENER,
          to: { kind: "position", position: LEAD },
          kind: "inform",
          body: "Hello.",
        },
        sendingAt(9_900, "send"),
      ),
    ).rejects.toThrow();
    expect(await world.log()).toHaveLength(before);
  });
});

describe("reading a mailbox token's subject", () => {
  const read = (subject: string) => {
    const result = mailboxTokenSubject(subject);
    return result.ok ? result.value : "refused";
  };

  it("reads the position's id, the generation and the last valid instant", () => {
    expect(read("position-2.3.3609000")).toEqual({ position: "position-2", generation: 3, validUntil: 3_609_000 });
    expect(read("position-2.1.0")).toEqual({ position: "position-2", generation: 1, validUntil: 0 });
    expect(read("position-2.1.-5")).toEqual({ position: "position-2", generation: 1, validUntil: -5 });
  });

  it("takes an instant a number holds exactly: the largest safe integer is read, one more refused", () => {
    expect(read(`position-2.1.${Number.MAX_SAFE_INTEGER}`)).toMatchObject({ validUntil: Number.MAX_SAFE_INTEGER });
    expect(read("position-2.1.9007199254740992")).toBe("refused");
    expect(read("position-2.9007199254740992.1")).toBe("refused");
  });

  it("refuses every other text, so one token has one text", () => {
    const refused = [
      "position-2.1.01",
      "position-2.1.+1",
      "position-2.1.-0",
      "position-2.1.1e3",
      "position-2.0.1",
      "position-2.01.1",
      "position-2.1",
      "position-2.1.1.1",
      "position 2.1.1",
      ".1.1",
      "",
    ];
    for (const subject of refused) {
      expect([subject, read(subject)]).toEqual([subject, "refused"]);
    }
  });
});
