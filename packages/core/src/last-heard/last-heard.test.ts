import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  DOCUMENT,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { olderMigrations } from "../../test-support/older-migrations.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";
import { MAILBOX_TOKEN_LIFETIME } from "../mailbox-token/mailbox-token.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { SESSION_LINK_MAX_LENGTH, sessionLink } from "../session-link/session-link.ts";
import type { SqlValue } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import {
  CONTACT_GRANULARITY,
  type Contact,
  type LastHeard,
  listeningOf,
  PRESENCE_WINDOW,
  presenceOf,
} from "./last-heard.ts";

// When the control plane last heard from a position's session: the table
// through its own writer and reader, then every way a call over HTTP records
// a contact, and every way it records none.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const POSITION = made(positionId("position-1"));
const LINK = "https://example.test/code/session_one";
const OTHER_LINK = "https://example.test/code/session_two";

function heard(generation: number, at: number, position: PositionId = POSITION): LastHeard {
  return { position, generation, at: made(instant(at)) };
}

/** A contact as `heard` gives it, recorded as any call but a receive is. */
function record(contact: LastHeard): Promise<void> {
  return recordAs(contact, "other");
}

function recordAs(contact: LastHeard, kind: Contact["kind"]): Promise<void> {
  const { position, generation, at, link } = contact;
  return world.core((core, host) =>
    host.storage.transaction((tx) =>
      core.recordContact(tx, { position, generation, at, kind, ...(link === undefined ? {} : { link }) }),
    ),
  );
}

/** A contact as `heard` gives it, carrying a session's link. */
function linked(generation: number, at: number, text: string, position: PositionId = POSITION): LastHeard {
  return { ...heard(generation, at, position), link: made(sessionLink(text)) };
}

/** A receive's contact, which records an ask for mail as well. */
function asked(contact: LastHeard): Promise<void> {
  return recordAs(contact, "receive");
}

/** What the table holds after a contact and asks at the times given. */
function heardAsked(generation: number, at: number, askedAt: number, position: PositionId = POSITION): LastHeard {
  return { ...heard(generation, at, position), askedAt: made(instant(askedAt)) };
}

function lastHeard(position: string = POSITION): Promise<LastHeard | undefined> {
  return world.core((core, host) =>
    host.storage.transaction((tx) => core.lastHeardFrom(tx, made(positionId(position)))),
  );
}

function insertRow(row: readonly SqlValue[]): Promise<void> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.exec(
        row.length === 3
          ? "INSERT INTO last_heard (position_id, generation, heard_at) VALUES (?, ?, ?)"
          : row.length === 4
            ? "INSERT INTO last_heard (position_id, generation, heard_at, asked_at) VALUES (?, ?, ?, ?)"
            : "INSERT INTO last_heard (position_id, generation, heard_at, asked_at, link) VALUES (?, ?, ?, ?, ?)",
        row,
      ),
    ),
  );
}

describe("the table", () => {
  it("holds nothing for a position no session has made contact for", async () => {
    expect(await lastHeard()).toBeUndefined();
  });

  it("reads back a contact recorded, by the position's id", async () => {
    await record(heard(1, 5_000));

    expect(await lastHeard()).toEqual(heard(1, 5_000));
    expect(await lastHeard("position-2")).toBeUndefined();
  });

  it("keeps one row per position", async () => {
    await record(heard(1, 5_000));
    await record(heard(2, 6_000, made(positionId("position-2"))));

    expect(await lastHeard()).toEqual(heard(1, 5_000));
    expect(await lastHeard("position-2")).toEqual(heard(2, 6_000, made(positionId("position-2"))));
  });

  it("moves the time forward for the same generation by the granularity, a minute", async () => {
    await record(heard(1, 5_000));

    await record(heard(1, 65_000));

    expect(CONTACT_GRANULARITY).toBe(60_000);
    expect(await lastHeard()).toEqual(heard(1, 65_000));
  });

  it("moves the time forward by more than the granularity", async () => {
    await record(heard(1, 5_000));

    await record(heard(1, 500_000));

    expect(await lastHeard()).toEqual(heard(1, 500_000));
  });

  it.each([
    ["a millisecond less than the granularity after", 64_999],
    ["a millisecond after", 5_001],
    ["at the same instant", 5_000],
    ["a millisecond before", 4_999],
    ["long before", 0],
  ])("changes nothing for a contact of the same generation %s", async (_name, at) => {
    await record(heard(1, 5_000));

    await record(heard(1, at));

    expect(await lastHeard()).toEqual(heard(1, 5_000));
  });

  it.each([
    ["later", 5_001],
    ["at the same instant", 5_000],
    ["earlier", 4_999],
  ])("replaces the row with a later generation's contact, whatever its time: %s", async (_name, at) => {
    await record(heard(1, 5_000));

    await record(heard(2, at));

    expect(await lastHeard()).toEqual(heard(2, at));
  });

  it.each([
    ["later", 5_001],
    ["at the same instant", 5_000],
    ["earlier", 4_999],
  ])("writes nothing for an earlier generation's contact, whatever its time: %s", async (_name, at) => {
    await record(heard(2, 5_000));

    await record(heard(1, at));

    expect(await lastHeard()).toEqual(heard(2, 5_000));
  });

  it("takes the largest generation a number holds exactly, and refuses one past it", async () => {
    await record(heard(Number.MAX_SAFE_INTEGER, 5_000));
    expect(await lastHeard()).toEqual(heard(Number.MAX_SAFE_INTEGER, 5_000));

    await expect(record(heard(Number.MAX_SAFE_INTEGER + 1, 6_000))).rejects.toThrow(/could not be read back/);
    expect(await lastHeard()).toEqual(heard(Number.MAX_SAFE_INTEGER, 5_000));
  });

  it("refuses to write a contact it could not read back, and writes nothing", async () => {
    await expect(record(heard(0, 5_000))).rejects.toThrow(/A contact from position position-1 could not be read back/);

    expect(await lastHeard()).toBeUndefined();
  });

  it("keeps no ask for a contact that is not a receive", async () => {
    await record(heard(1, 5_000));

    const kept = await lastHeard();
    expect(kept).toEqual(heard(1, 5_000));
    expect(kept !== undefined && Object.hasOwn(kept, "askedAt")).toBe(false);
  });

  it("keeps a receive's time as its ask and as its contact", async () => {
    await asked(heard(1, 5_000));

    expect(await lastHeard()).toEqual(heardAsked(1, 5_000, 5_000));
  });

  it("moves the contact but not the ask for a heartbeat, or any call but a receive, a minute on", async () => {
    await asked(heard(1, 5_000));

    await record(heard(1, 65_000));

    expect(await lastHeard()).toEqual(heardAsked(1, 65_000, 5_000));
  });

  it("moves both times for a receive five minutes after both, the ask's granularity", async () => {
    await asked(heard(1, 5_000));

    await asked(heard(1, 305_000));

    expect(await lastHeard()).toEqual(heardAsked(1, 305_000, 305_000));
  });

  it("moves the contact but not the ask for a receive a minute on and less than five minutes after the ask", async () => {
    await asked(heard(1, 5_000));

    await asked(heard(1, 304_999));

    expect(await lastHeard()).toEqual(heardAsked(1, 304_999, 5_000));
  });

  it("moves the ask, and the contact with it, for a receive five minutes after the ask, less than a minute after the contact", async () => {
    await asked(heard(1, 5_000));
    await record(heard(1, 300_000));

    await asked(heard(1, 305_000));

    expect(await lastHeard()).toEqual(heardAsked(1, 305_000, 305_000));
  });

  it("moves the ask for a receive that arrives after a later contact, and leaves the later contact kept", async () => {
    await asked(heard(1, 5_000));
    await record(heard(1, 400_000));

    await asked(heard(1, 310_000));

    expect(await lastHeard()).toEqual(heardAsked(1, 400_000, 310_000));
  });

  it("writes a working session's row no more than once a minute and a fifth, its asks and contacts interleaved", async () => {
    // For half an hour, a heartbeat every thirty seconds and a listener's
    // receive every ninety, fifteen seconds after a heartbeat: were the ask
    // moved by the contact's minute, nearly every receive would write a row of
    // its own, some fifty in all.
    const calls = [
      ...Array.from({ length: 60 }, (_, index) => ({ at: (index + 1) * 30_000, kind: "other" as const })),
      ...Array.from({ length: 20 }, (_, index) => ({ at: index * 90_000 + 15_000, kind: "receive" as const })),
    ].sort((one, other) => one.at - other.at);
    let writes = 0;
    let before = await lastHeard();
    for (const call of calls) {
      await (call.kind === "receive" ? asked(heard(1, call.at)) : record(heard(1, call.at)));
      const after = await lastHeard();
      if (JSON.stringify(after) !== JSON.stringify(before)) writes += 1;
      before = after;
    }
    expect(writes).toBeLessThanOrEqual(36);
  }, 30_000);

  it("keeps a first ask whenever it comes, less than a minute after the contact kept", async () => {
    await record(heard(1, 5_000));

    await asked(heard(1, 5_001));

    expect(await lastHeard()).toEqual(heardAsked(1, 5_001, 5_001));
  });

  it.each([
    ["a millisecond less than the ask's granularity after", 304_999, 304_999],
    ["a millisecond less than the contact's granularity after", 64_999, 5_000],
    ["at the same instant", 5_000, 5_000],
    ["before", 4_999, 5_000],
  ])("leaves the ask for a receive of the same generation %s it", async (_name, at, contact) => {
    await asked(heard(1, 5_000));

    await asked(heard(1, at));

    expect(await lastHeard()).toEqual(heardAsked(1, contact, 5_000));
  });

  it("clears the ask when a later generation's contact is not a receive", async () => {
    await asked(heard(1, 5_000));

    await record(heard(2, 6_000));

    const kept = await lastHeard();
    expect(kept).toEqual(heard(2, 6_000));
    expect(kept !== undefined && Object.hasOwn(kept, "askedAt")).toBe(false);
  });

  it("starts a later generation's ask from its own receive, whatever its time", async () => {
    await asked(heard(1, 5_000));

    await asked(heard(2, 4_000));

    expect(await lastHeard()).toEqual(heardAsked(2, 4_000, 4_000));
  });

  it("writes no ask for an earlier generation's receive", async () => {
    await record(heard(2, 5_000));

    await asked(heard(1, 500_000));

    expect(await lastHeard()).toEqual(heard(2, 5_000));
  });

  it("keeps the link a contact carries, and none for a contact that carries none", async () => {
    await record(heard(1, 5_000));
    const unlinked = await lastHeard();

    await record(linked(1, 65_000, LINK));

    expect(unlinked !== undefined && Object.hasOwn(unlinked, "link")).toBe(false);
    expect(await lastHeard()).toEqual(linked(1, 65_000, LINK));
  });

  it("writes a link that differs from the one kept at once, whatever the granularity, and moves the time kept to it", async () => {
    await record(linked(1, 5_000, LINK));

    await record(linked(1, 5_001, OTHER_LINK));

    expect(await lastHeard()).toEqual(linked(1, 5_001, OTHER_LINK));
  });

  it("keeps a later link when a contact from before it comes late with an older one", async () => {
    await record(linked(1, 5_000, LINK));
    await record(linked(1, 30_000, OTHER_LINK));

    await record(linked(1, 20_000, LINK));

    expect(await lastHeard()).toEqual(linked(1, 30_000, OTHER_LINK));
  });

  it("takes a link from a contact at the very time kept", async () => {
    await record(linked(1, 5_000, LINK));

    await record(linked(1, 5_000, OTHER_LINK));

    expect(await lastHeard()).toEqual(linked(1, 5_000, OTHER_LINK));
  });

  it("writes a first link at once, though the contact moves no time", async () => {
    await asked(heard(1, 5_000));

    await record(linked(1, 4_000, LINK));

    expect(await lastHeard()).toEqual({ ...heardAsked(1, 5_000, 5_000), link: made(sessionLink(LINK)) });
  });

  it("changes nothing for the same link again within the granularity", async () => {
    await record(linked(1, 5_000, LINK));

    await record(linked(1, 64_999, LINK));

    expect(await lastHeard()).toEqual(linked(1, 5_000, LINK));
  });

  it("keeps the link for its generation when a later contact of it carries none, as a hook's or a shell's may", async () => {
    await record(linked(1, 5_000, LINK));

    await record(heard(1, 65_000));
    await asked(heard(1, 500_000));

    expect(await lastHeard()).toEqual({ ...heardAsked(1, 500_000, 500_000), link: made(sessionLink(LINK)) });
  });

  it("drops an earlier generation's link at a later one's contact that carries none", async () => {
    await record(linked(1, 5_000, LINK));

    await record(heard(2, 6_000));

    const kept = await lastHeard();
    expect(kept).toEqual(heard(2, 6_000));
    expect(kept !== undefined && Object.hasOwn(kept, "link")).toBe(false);
  });

  it("takes a later generation's own link", async () => {
    await record(linked(1, 5_000, LINK));

    await record(linked(2, 4_000, OTHER_LINK));

    expect(await lastHeard()).toEqual(linked(2, 4_000, OTHER_LINK));
  });

  it("writes no link for an earlier generation's contact", async () => {
    await record(linked(2, 5_000, LINK));

    await record(linked(1, 500_000, OTHER_LINK));

    expect(await lastHeard()).toEqual(linked(2, 5_000, LINK));
  });

  it.each([
    ["a generation of 0", ["position-1", 0, 5_000]],
    ["a generation that is not an integer", ["position-1", 1.5, 5_000]],
    ["a time that is not an integer", ["position-1", 1, 5_000.5]],
    ["a time stored as text", ["position-1", 1, new TextEncoder().encode("5000")]],
    ["an ask that is not an integer", ["position-1", 1, 5_000, 5_000.5]],
    ["an ask stored as text", ["position-1", 1, 5_000, new TextEncoder().encode("5000")]],
    ["a link that is not https", ["position-1", 1, 5_000, null, "http://example.test/"]],
    [
      "a link past the bound",
      ["position-1", 1, 5_000, null, `https://example.test/${"a".repeat(SESSION_LINK_MAX_LENGTH)}`],
    ],
    ["a link stored as a number", ["position-1", 1, 5_000, null, 5]],
  ] satisfies readonly (readonly [string, readonly SqlValue[]])[])(
    "throws when a stored row does not parse: %s",
    async (_name, row) => {
      await insertRow(row);

      await expect(lastHeard()).rejects.toThrow(/The last contact from position position-1 does not parse/);
    },
  );
});

/** A token as the `Authorization` header carries it. */
function bearer(token: string): PostOptions {
  return { authorization: `Bearer ${token}` };
}

const ADA = { person: "ada-credential" } as const;
const REPORTED_AT = 30_000;

/** A topology with one position, `payments/lead`, and a code issued for it. Returns the position's id. */
async function applied(): Promise<string> {
  const answer = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
        ADA,
      ),
    ),
  );
  const position = answer.positions[0]?.id;
  if (position === undefined) throw new Error("The apply made no position");
  return position;
}

/** A session reported in at the position, at `now`, with a code of its own. */
async function reportIn(position: string, name: string, now = REPORTED_AT) {
  const { code } = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post(
        "issue_enrolment_code",
        { commandId: `issue-${name}`, topology: "build", position },
        { ...ADA, now: 20_000 },
      ),
    ),
  );
  return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: name, code }, { now })));
}

function refusal(answer: Answer): unknown {
  const body = answer.body;
  if (typeof body !== "object" || body === null || !("error" in body)) {
    throw new Error(`Expected a refusal, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.error;
}

describe("a contact over HTTP", () => {
  it("is recorded by report-in, for the generation it bound, at its time", async () => {
    const position = await applied();

    const reported = await reportIn(position, "first");

    expect(await lastHeard(position)).toEqual(heard(reported.generation, REPORTED_AT, made(positionId(position))));
  });

  it("is recorded again by a retry of report-in, at the retry's time", async () => {
    const position = await applied();
    const { code } = issuedEnrolmentCodeAnswer.parse(
      resultOf(await world.post("issue_enrolment_code", { commandId: "issue", topology: "build", position }, ADA)),
    );
    resultOf(await world.post("report_in", { commandId: "report", code }, { now: REPORTED_AT }));

    resultOf(await world.post("report_in", { commandId: "report", code }, { now: REPORTED_AT + 60_000 }));

    expect(await lastHeard(position)).toEqual(heard(1, REPORTED_AT + 60_000, made(positionId(position))));
  });

  it("is a heartbeat's whole work: answered 200 with an empty object, and nothing stored but the time", async () => {
    const position = await applied();
    const { token } = await reportIn(position, "first");
    const [log, outcomes] = [await world.log(), await world.outcomeIds()];

    const answer = await world.post("heartbeat", {}, { ...bearer(token), now: 90_000 });

    expect({ status: answer.status, body: answer.body }).toEqual({ status: 200, body: { result: {} } });
    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
    expect(await lastHeard(position)).toEqual(heard(1, 90_000, made(positionId(position))));
  });

  it("is recorded for every route a session token reaches, whatever the route then answers", async () => {
    const position = await applied();
    const { token } = await reportIn(position, "first");
    const calls: readonly [string, unknown][] = [
      ["receive", { topology: "build", after: 0 }],
      ["fetch", { topology: "build", delivery: "unknown" }],
      ["ack_receipt", { commandId: "ack", topology: "build", delivery: "unknown" }],
      ["ack_processing", { commandId: "done", topology: "build", delivery: "unknown", outcome: "finished" }],
      ["issue_mailbox_token", {}],
      [
        "send",
        { commandId: "send", topology: "build", to: { kind: "position", position }, kind: "direct", body: "hello" },
      ],
      // A person's route, refused as `caller_not_allowed`, and a body that is not the route's input.
      ["apply_topology", { commandId: "again", topology: "build", baseVersion: 1, document: DOCUMENT }],
      ["heartbeat", []],
    ];

    for (const [index, [operation, body]] of calls.entries()) {
      // A minute apart, so each contact moves the time by the granularity.
      const now = REPORTED_AT + (index + 1) * 60_000;
      await world.post(operation, body, { ...bearer(token), now });

      // No call under the session token is an ask, the receive included.
      const kept = await lastHeard(position);
      expect({ operation, heard: kept }).toEqual({ operation, heard: heard(1, now, made(positionId(position))) });
      expect(kept !== undefined && Object.hasOwn(kept, "askedAt")).toBe(false);
    }
  });

  it("is recorded for a receive under the listener's mailbox token", async () => {
    const position = await applied();
    const { mailboxToken } = await reportIn(position, "first");

    const answer = await world.post(
      "receive",
      { topology: "build", after: 0 },
      { ...bearer(mailboxToken.text), now: 90_000 },
    );

    expect(answer.status).toBe(200);
    expect(await lastHeard(position)).toEqual(heardAsked(1, 90_000, 90_000, made(positionId(position))));
  });

  it("is no ask for mail at report-in, though its answer lists the mail waiting", async () => {
    const position = await applied();

    await reportIn(position, "first");

    const kept = await lastHeard(position);
    expect(kept).toEqual(heard(1, REPORTED_AT, made(positionId(position))));
    expect(kept !== undefined && Object.hasOwn(kept, "askedAt")).toBe(false);
  });

  it("is no ask for a receive under the session token, as `inbox` makes, since only a listener holds the mailbox token", async () => {
    const position = await applied();
    const { token, mailboxToken } = await reportIn(position, "first");

    await world.post("receive", { topology: "build", after: 0 }, { ...bearer(token), now: 90_000 });
    const afterInbox = await lastHeard(position);
    await world.post("receive", { topology: "build", after: 0 }, { ...bearer(mailboxToken.text), now: 150_000 });
    await world.post("heartbeat", {}, { ...bearer(token), now: 210_000 });

    expect(afterInbox).toEqual(heard(1, 90_000, made(positionId(position))));
    expect(afterInbox !== undefined && Object.hasOwn(afterInbox, "askedAt")).toBe(false);
    // The listener's ask is kept, and a heartbeat after it moves the contact alone.
    expect(await lastHeard(position)).toEqual(heardAsked(1, 210_000, 150_000, made(positionId(position))));
  });

  it("starts a new binding's record at its report-in, even at an earlier time than the last binding's", async () => {
    const position = await applied();
    const first = await reportIn(position, "first");
    await world.post("heartbeat", {}, { ...bearer(first.token), now: 50_000 });

    // The second session's report-in is served at an earlier time, as a host's clock may give.
    const second = await reportIn(position, "second", 45_000);

    expect(await lastHeard(position)).toEqual(heard(second.generation, 45_000, made(positionId(position))));
    expect(second.generation).toBe(first.generation + 1);
  });
});

describe("a workspace written before the ask was kept", () => {
  it("opens with each contact kept and no ask, which the next receive records", async () => {
    const position = await applied();
    const { token, mailboxToken } = await reportIn(position, "first");
    // As a workspace stood before step 10: no column for the ask, nor the step after it.
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("DROP INDEX person_sent", []);
        await tx.exec("DROP INDEX inbox_collection", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN collect_by", []);
        await tx.exec("ALTER TABLE command_outcomes DROP COLUMN request_fingerprint", []);
        await tx.exec("DROP TABLE group_positions", []);
        await tx.exec("DROP TABLE position_names", []);
        // Step 27's indexes, the parts of a session's unread mail.
        for (const index of ["inbox_unreceipted", "inbox_receipted"]) await tx.exec(`DROP INDEX ${index}`, []);
        await tx.exec("ALTER TABLE last_heard DROP COLUMN asked_at", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN receipt_generation", []);
        // Step 12's and 13's columns too, step 13's index, and the list's version, which their open rebuilds.
        await tx.exec("ALTER TABLE position_list DROP COLUMN topology_version", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN draining_since", []);
        await tx.exec("DROP INDEX position_list_by_key", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN retired_in", []);
        await tx.exec("DELETE FROM projector_versions WHERE projector = 'position_list'", []);
        // Step 14's table too, the inbox's returns.
        await tx.exec("DROP TABLE inbox_returns", []);
        // Step 15's index, put back as step 6 made it.
        await tx.exec("DROP INDEX inbox_open", []);
        await tx.exec(
          "CREATE INDEX inbox_outstanding ON inbox (mailbox, sequence) WHERE state <> 'processing_acked'",
          [],
        );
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
        await olderMigrations(tx, 10);
      }),
    );

    await world.post("heartbeat", {}, { ...bearer(token), now: 90_000 });
    const kept = await lastHeard(position);
    expect(kept).toEqual(heard(1, 90_000, made(positionId(position))));
    expect(kept !== undefined && Object.hasOwn(kept, "askedAt")).toBe(false);

    await world.post("receive", { topology: "build", after: 0 }, { ...bearer(mailboxToken.text), now: 95_000 });
    expect(await lastHeard(position)).toEqual(heardAsked(1, 95_000, 95_000, made(positionId(position))));
  });
});

describe("no contact over HTTP", () => {
  // Each call comes a minute or more after the contact kept, so a contact
  // recorded by mistake would move it and fail the test.
  it("is recorded for a token that does not check, of either kind", async () => {
    const position = await applied();
    const { token, mailboxToken } = await reportIn(position, "first");
    const forged = (text: string) => `${text.slice(0, -1)}${text.endsWith("0") ? "1" : "0"}`;

    expect(refusal(await world.post("heartbeat", {}, { ...bearer(forged(token)), now: 95_000 }))).toEqual({
      code: "session_token_invalid",
    });
    expect(
      refusal(
        await world.post(
          "receive",
          { topology: "build", after: 0 },
          { ...bearer(forged(mailboxToken.text)), now: 95_000 },
        ),
      ),
    ).toEqual({ code: "mailbox_token_invalid" });

    expect(await lastHeard(position)).toEqual(heard(1, REPORTED_AT, made(positionId(position))));
  });

  it("is recorded for a mailbox token past its last valid instant", async () => {
    const position = await applied();
    const { mailboxToken } = await reportIn(position, "first");
    const past = REPORTED_AT + MAILBOX_TOKEN_LIFETIME + 1;

    const answer = await world.post(
      "receive",
      { topology: "build", after: 0 },
      { ...bearer(mailboxToken.text), now: past },
    );

    expect(refusal(answer)).toEqual({ code: "mailbox_token_invalid" });
    expect(await lastHeard(position)).toEqual(heard(1, REPORTED_AT, made(positionId(position))));
  });

  it("is recorded for a replaced session's tokens: the later session's record stands", async () => {
    const position = await applied();
    const first = await reportIn(position, "first");
    await reportIn(position, "second", 40_000);

    expect(refusal(await world.post("heartbeat", {}, { ...bearer(first.token), now: 100_000 }))).toEqual({
      code: "session_replaced",
      stop: true,
    });
    expect(
      refusal(
        await world.post(
          "receive",
          { topology: "build", after: 0 },
          { ...bearer(first.mailboxToken.text), now: 100_000 },
        ),
      ),
    ).toEqual({ code: "session_replaced", stop: true });

    expect(await lastHeard(position)).toEqual(heard(2, 40_000, made(positionId(position))));
  });

  it("is recorded for a mailbox token on the heartbeat, which takes a session token alone", async () => {
    const position = await applied();
    const { mailboxToken } = await reportIn(position, "first");

    const answer = await world.post("heartbeat", {}, { ...bearer(mailboxToken.text), now: 95_000 });

    expect(refusal(answer)).toEqual({ code: "session_token_invalid" });
    expect(await lastHeard(position)).toEqual(heard(1, REPORTED_AT, made(positionId(position))));
  });

  it("is a person's: a person's heartbeat is refused, and a person's call records nothing", async () => {
    const position = await applied();
    await reportIn(position, "first");
    const before = await world.everyValue();

    expect(refusal(await world.post("heartbeat", {}, { ...ADA, now: 95_000 }))).toEqual({ code: "caller_not_allowed" });
    await world.post("receive", { topology: "build", after: 0 }, { ...ADA, now: 95_000 });

    expect(await world.everyValue()).toEqual(before);
  });

  it("is recorded for a report-in refused", async () => {
    const position = await applied();
    const { code } = issuedEnrolmentCodeAnswer.parse(
      resultOf(await world.post("issue_enrolment_code", { commandId: "issue", topology: "build", position }, ADA)),
    );
    resultOf(await world.post("report_in", { commandId: "report", code }, { now: REPORTED_AT }));

    // The code is used once: a second report-in with it, under another command id, is refused.
    const again = await world.post(
      "report_in",
      { commandId: "again", code },
      { now: REPORTED_AT + CONTACT_GRANULARITY },
    );

    expect(refusal(again)).toEqual({ code: "enrolment_code_used" });
    expect(await lastHeard(position)).toEqual(heard(1, REPORTED_AT, made(positionId(position))));
  });
});

describe("presence", () => {
  const HEARD_AT = 100_000;
  const at = (milliseconds: number) => made(instant(milliseconds));

  it("is a window of 15 minutes, counted from a minute after the time kept", () => {
    expect([PRESENCE_WINDOW, CONTACT_GRANULARITY]).toEqual([900_000, 60_000]);
  });

  it.each([
    ["heard from just now", HEARD_AT, true],
    ["at the window's end from the time kept", HEARD_AT + 900_000, true],
    ["at the window's end plus the granularity", HEARD_AT + 960_000, true],
    ["a millisecond past the window plus the granularity", HEARD_AT + 960_001, false],
    ["long after", HEARD_AT + 86_400_000, false],
  ])("for the current binding's session %s, gives the time, present %s", (_name, now, present) => {
    expect(presenceOf({ generation: 2, heard: heard(2, HEARD_AT), now: at(now) })).toEqual({
      lastHeardAt: HEARD_AT,
      present,
    });
  });

  it("is not present, with no time, when the binding's session was never heard from", () => {
    const presence = presenceOf({ generation: 1, heard: undefined, now: at(HEARD_AT) });

    expect(presence).toEqual({ present: false });
    expect(Object.hasOwn(presence, "lastHeardAt")).toBe(false);
  });

  it("is not present, with no time, for a position with no session bound and no contact", () => {
    expect(presenceOf({ generation: undefined, heard: undefined, now: at(HEARD_AT) })).toEqual({ present: false });
  });

  it("is not present, with no time, when the last contact is an earlier session's, however recent", () => {
    const presence = presenceOf({ generation: 2, heard: heard(1, HEARD_AT), now: at(HEARD_AT) });

    expect(presence).toEqual({ present: false });
    expect(Object.hasOwn(presence, "lastHeardAt")).toBe(false);
  });

  it.each([
    ["a later generation than the binding's", 2, 3],
    ["any generation for a position never bound", undefined, 1],
  ])("throws on a contact of %s", (_name, generation, contact) => {
    expect(() => presenceOf({ generation, heard: heard(contact, HEARD_AT), now: at(HEARD_AT) })).toThrow(
      /past its binding's/,
    );
  });
});

describe("listening", () => {
  const ASKED_AT = 100_000;
  const at = (milliseconds: number) => made(instant(milliseconds));

  it.each([
    ["asked just now", ASKED_AT, true],
    ["at the window's end from the time kept", ASKED_AT + 900_000, true],
    ["at the window's end plus the contact's granularity", ASKED_AT + 960_000, true],
    ["at the window's end plus the ask's granularity", ASKED_AT + 1_200_000, true],
    ["a millisecond past the window plus the ask's granularity", ASKED_AT + 1_200_001, false],
    ["long after", ASKED_AT + 86_400_000, false],
  ])("for the current binding's session that %s, gives the time, listening %s", (_name, now, listening) => {
    expect(listeningOf({ generation: 2, heard: heardAsked(2, now, ASKED_AT), now: at(now) })).toEqual({
      lastAskedAt: ASKED_AT,
      listening,
    });
  });

  it("is not listening, with no time, when the binding's session was heard from but never asked", () => {
    const listening = listeningOf({ generation: 1, heard: heard(1, ASKED_AT), now: at(ASKED_AT) });

    expect(listening).toEqual({ listening: false });
    expect(Object.hasOwn(listening, "lastAskedAt")).toBe(false);
  });

  it("is not listening, with no time, for a position with no contact, bound or not", () => {
    expect(listeningOf({ generation: 1, heard: undefined, now: at(ASKED_AT) })).toEqual({ listening: false });
    expect(listeningOf({ generation: undefined, heard: undefined, now: at(ASKED_AT) })).toEqual({ listening: false });
  });

  it("is not listening, with no time, when the ask is an earlier session's, however recent", () => {
    const listening = listeningOf({ generation: 2, heard: heardAsked(1, ASKED_AT, ASKED_AT), now: at(ASKED_AT) });

    expect(listening).toEqual({ listening: false });
    expect(Object.hasOwn(listening, "lastAskedAt")).toBe(false);
  });

  it.each([
    ["a later generation than the binding's", 2, 3],
    ["any generation for a position never bound", undefined, 1],
  ])("throws on a contact of %s", (_name, generation, contact) => {
    expect(() =>
      listeningOf({ generation, heard: heardAsked(contact, ASKED_AT, ASKED_AT), now: at(ASKED_AT) }),
    ).toThrow(/past its binding's/);
  });
});
