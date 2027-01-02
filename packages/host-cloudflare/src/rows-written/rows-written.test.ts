import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  ASK_GRANULARITY,
  appliedTopologyAnswer,
  bindRole,
  CONTACT_GRANULARITY,
  type ConversationRead,
  commandId,
  handle,
  instant,
  issuedEnrolmentCodeAnswer,
  listPositions,
  migrate,
  openWorkspace,
  parseTeamPath,
  positionId,
  readConversation,
  receivedAnswer,
  reportedInAnswer,
  SCHEMA_STEPS,
  type Storage,
  sentAnswer,
  topologyApplied,
  topologyName,
  workspaceTree,
} from "@politburo/core";
import { describe, expect, it } from "vitest";
import { WAKE_AT_KEY } from "../object-wake/object-wake.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import { reconcileMembership } from "../workspace-object/membership-producer.ts";

// The rows each kind of call writes, as the platform counts them for its daily
// allowance: the sum of `rowsWritten` over every cursor the object's SQL
// handed out during the call. A deployment on the free plan met that
// allowance and answered every call 500 until the next day (issue #218), so
// this is the measurement the design quotes, taken through the Worker's own
// fetch against a real Durable Object. A change that moves a number here
// fails the test: take the measurement again, and update the design's table
// and this one together.

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

function setting(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const AS_OWNER = `Owner ${setting(env.OWNER_TOKEN, "OWNER_TOKEN")}`;

type Cursor = SqlStorageCursor<Record<string, SqlStorageValue>>;

/** The rows the object's SQL has written, and read, since the count began. */
type RowCount = {
  readonly statements: () => number;
  readonly metadata: () => number;
  readonly written: () => number;
  readonly read: () => number;
};

/**
 * Puts a wrapper over the object's `sql.exec` that keeps every cursor it
 * hands out, so the rows each statement wrote can be summed after it ran. The
 * object's storage adapter reads `sql` afresh for each transaction, so it
 * meets the wrapper; an evicted instance's successor would not, and nothing
 * here evicts.
 */
async function countRows(workspace: string): Promise<RowCount> {
  const cursors: Cursor[] = [];
  const metadata: Cursor[] = [];
  await runInDurableObject(env.WORKSPACE.getByName(workspace), async (_instance, state) => {
    const sql = state.storage.sql;
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (statement: string, ...bindings: unknown[]): Cursor => {
        const cursor = exec(statement, ...bindings);
        cursors.push(cursor);
        if (/FROM (sqlite_schema|schema_migrations|migration_summary|pragma_table_info)\b/.test(statement))
          metadata.push(cursor);
        return cursor;
      },
    });
  });
  return {
    statements: () => cursors.length,
    metadata: () => metadata.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
    written: () => cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0),
    read: () => cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
  };
}

/** The rows the object's SQL wrote on `due`, and the writes wake made to the object's key-value storage and alarm. */
type WakeCount = { readonly due: () => number; readonly wake: () => number };

/**
 * As {@link countRows}, but keeps only the cursors of statements on `due`, and
 * counts each put, delete, alarm set and alarm deleted on the object's
 * storage or on the handle of a transaction it opens. Wake writes only in
 * transactions of the storage it holds, which is the same storage object, so
 * its writes meet the wrappers on the handle.
 */
async function countWake(workspace: string): Promise<WakeCount> {
  const cursors: Cursor[] = [];
  let wake = 0;
  await runInDurableObject(env.WORKSPACE.getByName(workspace), async (_instance, state) => {
    const sql = state.storage.sql;
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (statement: string, ...bindings: unknown[]): Cursor => {
        const cursor = exec(statement, ...bindings);
        if (/\bdue\b/.test(statement)) cursors.push(cursor);
        return cursor;
      },
    });
    const counted = (storage: DurableObjectStorage | DurableObjectTransaction): void => {
      for (const name of ["put", "delete", "setAlarm", "deleteAlarm"] as const) {
        const method = storage[name];
        Object.defineProperty(storage, name, {
          configurable: true,
          value: (...args: unknown[]): unknown => {
            wake += 1;
            return Reflect.apply(method, storage, args);
          },
        });
      }
    };
    counted(state.storage);
    // Wake writes in a transaction of the storage's own (#330), so its writes are counted there too.
    const transaction = state.storage.transaction.bind(state.storage);
    Object.defineProperty(state.storage, "transaction", {
      configurable: true,
      value: <T>(work: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> =>
        transaction((txn) => {
          counted(txn);
          return work(txn);
        }),
    });
  });
  return { due: () => cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0), wake: () => wake };
}

type Answer = { readonly status: number; readonly body: unknown };

function resultOf(answer: Answer): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

type Post = (authorization: string | undefined, operation: string, body: unknown) => Promise<Answer>;

/** Sends to an operation of `workspace` through the Worker, as JSON, with the whole `Authorization` header or none. */
function poster(workspace: string): Post {
  return async (authorization, operation, body) => {
    const response = await exports.default.fetch(
      new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
}

describe("the rows a call writes", () => {
  it("is none for an open of a workspace already at the current schema, and some for its first", async () => {
    const workspace = "rows-open";
    const count = await countRows(workspace);
    const open = (): Promise<void> =>
      runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance) => {
        const at = instant(1_000);
        if (!at.ok) throw new Error(at.error.code);
        await openWorkspace(instance.storage, { at: at.value });
      });

    await open();
    const first = count.written();
    const rows = count.read();
    const metadata = count.metadata();
    const statements = count.statements();
    await open();
    // The migration summary costs one read, regardless of the number of steps.
    expect([count.statements() - statements, count.read() - rows, count.metadata() - metadata]).toEqual([10, 12, 1]);

    // The first open shows the count sees the schema's writes, so the second's none is the open's own.
    expect(first).toBeGreaterThan(0);
    expect(count.written()).toBe(first);
  });

  it("is, for each kind of call, as the design's measurement says", async () => {
    const workspace = "rows-calls";
    const post = poster(workspace);
    // An apply the core refuses opens the workspace, so every call measured meets it at the current schema,
    // and applies no topology, so the apply measured is the workspace's first.
    await post(AS_OWNER, "apply_topology", { commandId: "too-far", topology: "build", baseVersion: 3, document: TEAM });
    const count = await countRows(workspace);
    const measured: Record<string, number> = {};
    const reads: Record<string, readonly number[]> = {};
    const measure = async (name: string, call: () => Promise<Answer>): Promise<Answer> => {
      const before = count.written();
      const rows = count.read();
      const metadata = count.metadata();
      const statements = count.statements();
      const answer = await call();
      measured[name] = count.written() - before;
      const opening = count.metadata() - metadata;
      reads[name] = [count.statements() - statements, opening, count.read() - rows - opening];
      return answer;
    };

    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await measure("apply a topology", () =>
          post(AS_OWNER, "apply_topology", { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM }),
        ),
      ),
    );
    const positionOf = (key: string): string => {
      const found = applied.positions.find((position) => position.key === key);
      if (found === undefined) throw new Error(`No position ${key}`);
      return found.id;
    };
    const issue = (position: string, commandId: string): Promise<Answer> =>
      post(AS_OWNER, "issue_enrolment_code", { commandId, topology: "build", position });
    const leadCode = issuedEnrolmentCodeAnswer.parse(resultOf(await issue(positionOf("payments/lead"), "issue-lead")));
    const workerCode = issuedEnrolmentCodeAnswer.parse(
      resultOf(await measure("issue an enrolment code", () => issue(positionOf("payments/worker"), "issue-worker"))),
    );
    const lead = reportedInAnswer.parse(
      resultOf(await post(undefined, "report_in", { commandId: "report-lead", code: leadCode.code })),
    );
    const worker = reportedInAnswer.parse(
      resultOf(
        await measure("report in", () =>
          post(undefined, "report_in", { commandId: "report-worker", code: workerCode.code }),
        ),
      ),
    );
    const asWorker = `Bearer ${worker.token}`;
    const listener = `Bearer ${worker.mailboxToken.text}`;
    const listen = { topology: "build", after: worker.mail.next };

    await measure("a call to an opened workspace that no route takes", () => post(AS_OWNER, "no_such_operation", {}));
    await measure("an empty receive with no wait", () => post(listener, "receive", listen));
    await measure("an empty held receive", () => post(listener, "receive", { ...listen, wait: 1 }));
    await measure("a heartbeat", () => post(asWorker, "heartbeat", {}));
    const sent = sentAnswer.parse(
      resultOf(
        await measure("a send to one position", () =>
          post(`Bearer ${lead.token}`, "send", {
            commandId: "send",
            topology: "build",
            to: { kind: "position", position: worker.position },
            kind: "direct",
            body: "Ship the release notes by noon.",
          }),
        ),
      ),
    );
    const received = receivedAnswer.parse(
      resultOf(await measure("a receive that hands over a notice", () => post(listener, "receive", listen))),
    );
    const delivery = received.notices[0]?.delivery;
    expect(delivery).toBe(sent.deliveries[0]);
    await measure("a fetch", () => post(asWorker, "fetch", { topology: "build", delivery }));
    await measure("a receive again from the cursor before the notice", () => post(listener, "receive", listen));
    await measure("an ack of receipt", () =>
      post(asWorker, "ack_receipt", { topology: "build", delivery, commandId: "receipt" }),
    );
    await measure("an ack of processing", () =>
      post(asWorker, "ack_processing", { topology: "build", delivery, commandId: "processing", outcome: "finished" }),
    );
    await measure("a person's list of positions", () =>
      post(AS_OWNER, "list_positions", { topology: "build", after: 0 }),
    );
    // What an idle listener still costs: a contact a minute or more after the
    // contact kept writes one row, and so does a receive five minutes or more
    // after the ask kept, the contact kept moving with it, so a listener
    // whose receives come every 45 seconds writes four rows every 315
    // seconds. A row is written once whichever moves, as the first two
    // below set both times back and the third sets back the ask alone. The
    // test sets a time kept back by its granularity, as it does not wait.
    const setBack = (times: { readonly contact: boolean }): Promise<void> =>
      runInDurableObject(env.WORKSPACE.getByName(workspace), (instance) =>
        instance.storage.transaction((tx) =>
          tx.exec(
            "UPDATE last_heard SET heard_at = CASE WHEN ? THEN ? ELSE heard_at END, asked_at = ? WHERE position_id = ?",
            [
              times.contact ? 1 : 0,
              Date.now() - CONTACT_GRANULARITY - 1_000,
              Date.now() - ASK_GRANULARITY - 1_000,
              worker.position,
            ],
          ),
        ),
      );
    await setBack({ contact: true });
    await measure("a heartbeat a minute after the time kept", () => post(asWorker, "heartbeat", {}));
    await setBack({ contact: true });
    await measure("an empty held receive a minute after the time kept", () =>
      post(listener, "receive", { topology: "build", after: received.next, wait: 1 }),
    );
    await setBack({ contact: false });
    await measure("an empty held receive five minutes after the ask kept, the contact recent", () =>
      post(listener, "receive", { topology: "build", after: received.next, wait: 1 }),
    );

    // Each session's calls come within a minute of its report-in, which wrote
    // its first contact, so none writes `last_heard` again but the first
    // receive, the session's first ask for mail, which report-in is not: a
    // contact moves its time kept only by a minute or more
    // (`CONTACT_GRANULARITY`), and an ask by five (`ASK_GRANULARITY`). A
    // contact a minute later writes one row, and so does an ask five minutes
    // later, as the last three show.
    // The calls take about a second, well inside that minute. Setting the
    // time kept ahead instead would let the forward-only rule, not the
    // granularity, keep them from writing.
    // SQL statements, opening metadata reads and all other reads. The named probe reads
    // zero rows and the summary one, even after wake storage appears.
    // Reconciliation adds one statement and nine reads with the single role and a pending mark.
    expect(reads).toMatchObject({
      "report in": [41, 1, 50],
      "an empty receive with no wait": [24, 1, 36],
      "a send to one position": [45, 1, 50],
      "a receive that hands over a notice": [32, 1, 49],
      "a fetch": [20, 1, 36],
      "a receive again from the cursor before the notice": [24, 1, 40],
      "an ack of receipt": [26, 1, 42],
      "an ack of processing": [24, 1, 38],
    });
    expect(measured).toEqual({
      // First owner schedules one singleton and one due row with its two indexes.
      "apply a topology": 22,
      "issue an enrolment code": 4,
      "report in": 9,
      "a call to an opened workspace that no route takes": 0,
      "an empty receive with no wait": 1,
      "an empty held receive": 0,
      "a heartbeat": 0,
      // Three of them are the mark of the recipient's unread mail to be judged (#14, step 2, change 3): the row,
      // its primary key's index and `due_by_time`, as a drain's end's mark counts. Two more are the counts the
      // limits on sending read (#381, part 2): the minute's row of `send_counts` and the delivery's place in
      // `send_not_taken`, each a table without a rowid, so one row each with no index beside it. One more is the
      // delivery's entry in `inbox_unreceipted`, the partial index of mail no receipt was acked for (#523), and
      // one the message's row in `message_others`, its number of other recipients, a table without a rowid (#592).
      "a send to one position": 20,
      // One of them is the delivery's entry in `inbox_unreceipted`, written again since its condition reads the
      // state the handover changes (#523).
      "a receive that hands over a notice": 7,
      // The receive gave the session the delivery, so neither the fetch nor the receive again adds a fact,
      // and neither records a handover (#417); before, each wrote the handover's four rows.
      "a fetch": 0,
      "a receive again from the cursor before the notice": 0,
      // One of them takes the delivery's place out of `send_not_taken` (#381, part 2), and one more is the
      // delivery leaving `inbox_unreceipted` for `inbox_receipted`, the partial index of acked receipts (#523).
      "an ack of receipt": 8,
      "an ack of processing": 5,
      "a person's list of positions": 0,
      "a heartbeat a minute after the time kept": 1,
      "an empty held receive a minute after the time kept": 1,
      "an empty held receive five minutes after the ask kept, the contact recent": 1,
    });
  });

  // What wake costs (#297), on a real drain: the worker's position drains by
  // an apply, and its session hands over with one delivery its listener never
  // collected. The mark a drain's end writes in its command's transaction
  // counts three rows (the row, its primary key's index and `due_by_time`),
  // and the run of the returns takes it away, one row more; they are summed
  // from the statements on `due` alone, apart from the end's events and
  // returns. Wake's own writes go to the object's key-value storage and its
  // alarm, which the platform bills as rows written too: each put or delete
  // of a key and each alarm set or deleted is counted here as one, though a
  // delete of several keys at once may bill one per key. The alarm comes a
  // minute after the hand-over; the test sets the time waiting back rather
  // than wait.
  it("is, for the mark of work due and the alarm, as the design's measurement says", async () => {
    const workspace = "rows-wake";
    const post = poster(workspace);
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await post(AS_OWNER, "apply_topology", {
          commandId: "apply",
          topology: "build",
          baseVersion: 0,
          document: TEAM,
        }),
      ),
    );
    const reportIn = async (
      key: string,
      name: string,
    ): Promise<{ readonly position: string; readonly token: string }> => {
      const position = applied.positions.find((each) => each.key === key)?.id;
      if (position === undefined) throw new Error(`No position ${key}`);
      const code = issuedEnrolmentCodeAnswer.parse(
        resultOf(
          await post(AS_OWNER, "issue_enrolment_code", { commandId: `issue-${name}`, topology: "build", position }),
        ),
      ).code;
      return reportedInAnswer.parse(
        resultOf(await post(undefined, "report_in", { commandId: `report-${name}`, code })),
      );
    };
    // Finish the initial report before measuring an unrelated drain.
    await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace));
    const lead = await reportIn("payments/lead", "lead");
    const worker = await reportIn("payments/worker", "worker");
    resultOf(
      await post(`Bearer ${lead.token}`, "send", {
        commandId: "send",
        topology: "build",
        to: { kind: "position", position: worker.position },
        kind: "direct",
        body: "Ship the release notes by noon.",
      }),
    );
    resultOf(
      await post(AS_OWNER, "apply_topology", {
        commandId: "drain",
        topology: "build",
        baseVersion: 1,
        document: { topology: "build", teams: { payments: { lead: TEAM.teams.payments.lead } } },
      }),
    );
    const stub = env.WORKSPACE.getByName(workspace);
    // The apply above removes a key, so it asked wake for its returns' time before its command (#330, point 2);
    // the test takes that time and the alarm away, so the hand-over measured meets no time waiting, as it would
    // once that alarm had run. It takes away the send's mark of the worker's unread mail too (#14, step 2,
    // change 3), which the send's own count above covers, so the alarms measured meet only the drain's mark.
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM due WHERE kind = 'unasked'");
      await state.storage.delete(WAKE_AT_KEY);
      await state.storage.deleteAlarm();
    });
    const rows = await countRows(workspace);
    const count = await countWake(workspace);
    const measured: Record<string, { readonly due: number; readonly wake: number }> = {};
    const measure = async (name: string, call: () => Promise<unknown>): Promise<void> => {
      const before = { due: count.due(), wake: count.wake() };
      await call();
      measured[name] = { due: count.due() - before.due, wake: count.wake() - before.wake };
    };

    await measure("a hand-over that returns one delivery", async () =>
      resultOf(await post(`Bearer ${worker.token}`, "hand_over", { commandId: "hand-over" })),
    );
    expect([rows.statements(), rows.metadata(), rows.read() - rows.metadata(), rows.written()]).toEqual([
      40, 1, 61, 21,
    ]);
    const prior = rows.read();
    const opened = rows.metadata();
    await runInDurableObject(stub, (_instance, state) => state.storage.put(WAKE_AT_KEY, 1));
    await measure("the alarm it asked for, a minute on", () => runDurableObjectAlarm(stub));
    expect([rows.read() - prior, rows.metadata() - opened]).toEqual([25, 2]);
    // The settle above deleted the alarm, so the platform's alarm is set again, with no time waiting, for the
    // handler to run at all.
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(Date.now()));
    const beforeIdle = rows.read();
    let ran = false;
    await measure("an alarm with nothing waiting", async () => {
      ran = await runDurableObjectAlarm(stub);
    });
    expect(ran).toBe(true);
    expect(rows.read()).toBe(beforeIdle);

    expect(measured).toEqual({
      // The ask before the command puts the time and sets the alarm; the ask after it finds that time waiting.
      "a hand-over that returns one delivery": { due: 4, wake: 2 },
      // Spending puts the retry's time and its key and sets its alarm; settling deletes both keys, the time and the
      // alarm. The seventh is the test pool's own delete of the alarm before it runs the handler, which a deployed
      // alarm's firing does not make.
      "the alarm it asked for, a minute on": { due: 0, wake: 7 },
      // Only the test pool's own delete of the alarm: the handler finds no time waiting and writes nothing.
      "an alarm with nothing waiting": { due: 0, wake: 1 },
    });
  });
});

describe("the rows a page of a session's unacked notices reads (#523)", () => {
  // The owners' rule: a page must not grow with mail the bound session acked
  // but is not done with, and the lead's: say what a long run of receipts an
  // earlier session of the position left open makes one page read.
  const RUN = 60;

  // Three calls for each of the run's 60 messages, through a real Durable Object: its own timeout.
  it("is the same before and after a long run of mail acked and not done, and a page or less per earlier session", {
    timeout: 60_000,
  }, async () => {
    const workspace = "rows-unacked";
    const post = poster(workspace);
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await post(AS_OWNER, "apply_topology", {
          commandId: "apply",
          topology: "build",
          baseVersion: 0,
          document: TEAM,
        }),
      ),
    );
    const worker = applied.positions.find((position) => position.key === "payments/worker")?.id;
    if (worker === undefined) throw new Error("No worker");
    const reportIn = async (name: string) => {
      const issued = issuedEnrolmentCodeAnswer.parse(
        resultOf(
          await post(AS_OWNER, "issue_enrolment_code", {
            commandId: `issue-${name}`,
            topology: "build",
            position: worker,
          }),
        ),
      );
      return reportedInAnswer.parse(
        resultOf(await post(undefined, "report_in", { commandId: `report-${name}`, code: issued.code })),
      );
    };
    const send = async (id: string): Promise<string> => {
      const sent = sentAnswer.parse(
        resultOf(
          await post(AS_OWNER, "send", {
            commandId: id,
            topology: "build",
            to: { kind: "position", position: worker },
            kind: "inform",
            body: id,
          }),
        ),
      );
      const [delivery] = sent.deliveries;
      if (delivery === undefined) throw new Error("The send made no delivery");
      return delivery;
    };
    const first = await reportIn("first");
    const asFirst = `Bearer ${first.token}`;
    const all = { topology: "build", after: 0, through: Number.MAX_SAFE_INTEGER };
    const count = await countRows(workspace);
    const readBy = async (token: string): Promise<{ readonly rows: number; readonly listed: number }> => {
      const before = count.read();
      const answer = resultOf(await post(token, "list_unacked", all));
      const rows = count.read() - before;
      if (typeof answer !== "object" || answer === null || !("notices" in answer) || !Array.isArray(answer.notices)) {
        throw new Error("Expected notices");
      }
      return { rows, listed: answer.notices.length };
    };

    await send("open-before");
    const before = await readBy(asFirst);
    for (let index = 0; index < RUN; index += 1) {
      const delivery = await send(`acked-${index}`);
      expect(await post(asFirst, "fetch", { topology: "build", delivery })).toMatchObject({ status: 200 });
      expect(
        await post(asFirst, "ack_receipt", { commandId: `receipt-${index}`, topology: "build", delivery }),
      ).toMatchObject({ status: 200 });
    }
    const after = await readBy(asFirst);
    const second = await readBy(`Bearer ${(await reportIn("second")).token}`);

    expect({ before, after, second }).toEqual({
      // Includes a pending membership mark on each open.
      before: { rows: 38, listed: 1 },
      // Four more, the seeks that find the receipts' generation and step past it, whatever the
      // run's length.
      after: { rows: 42, listed: 1 },
      // The first session's receipts are listed to the second as not acked by it: a row read for
      // each, at most a page of them for each earlier session that left receipts open.
      second: { rows: 105, listed: RUN + 1 },
    });
  });
});

it("keeps the named events probe and migration summary lookup independent of other tables", async () => {
  const workspace = "open-metadata";
  const stub = env.WORKSPACE.getByName(workspace);
  const measured = await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    const probe = () => {
      const cursor = sql.exec("SELECT 1 FROM pragma_table_info('events') LIMIT 1");
      const found = cursor.toArray().length;
      return [found, cursor.rowsRead, cursor.rowsWritten];
    };
    const summary = () => {
      const cursor = sql.exec("SELECT format, steps, digest FROM migration_summary WHERE id = 1");
      const found = cursor.toArray().length;
      return [found, cursor.rowsRead, cursor.rowsWritten];
    };
    const empty = probe();
    sql.exec(
      "CREATE TABLE migration_summary (id INTEGER PRIMARY KEY CHECK (id = 1), format INTEGER NOT NULL, steps INTEGER NOT NULL, digest TEXT NOT NULL)",
    );
    const absent = [probe(), summary()];
    sql.exec("CREATE TABLE events (sequence INTEGER PRIMARY KEY, stream_kind TEXT NOT NULL)");
    sql.exec("INSERT INTO migration_summary VALUES (1, 1, 32, 'sample')");
    const present = [probe(), summary()];
    for (let n = 0; n < 64; n++) {
      sql.exec(`CREATE TABLE extra_${n} (v INTEGER)`);
      sql.exec(`CREATE INDEX extra_key_${n} ON extra_${n} (v)`);
    }
    return { empty, absent, present, many: [probe(), summary()] };
  });
  // Each triple gives rows returned, rows read and rows written.
  expect(measured).toEqual({
    empty: [0, 0, 0],
    absent: [
      [0, 0, 0],
      [0, 1, 0],
    ],
    present: [
      [1, 0, 0],
      [1, 1, 0],
    ],
    many: [
      [1, 0, 0],
      [1, 1, 0],
    ],
  });
});

it.each([false, true])(
  "charges the same for a warm migration and probe after another step, table or index (applied: %s)",
  async (applied) => {
    const workspace = applied ? "open-growth-applied" : "open-growth";
    const stub = env.WORKSPACE.getByName(workspace);
    const counts = await countRows(workspace);
    const at = instant(1000);
    if (!at.ok) throw new Error(at.error.code);
    const steps = [...SCHEMA_STEPS];
    const open = () =>
      runInDurableObject(stub, async ({ storage }) => {
        await migrate(storage, { steps, at: at.value });
      });
    const probe = () => runInDurableObject(stub, ({ storage }) => topologyApplied(storage));
    const cost = async (work: () => Promise<unknown>) => {
      const reads = counts.read();
      const writes = counts.written();
      await work();
      return [counts.read() - reads, counts.written() - writes];
    };
    expect(await probe()).toBe(false);
    await open();
    const warm = await cost(open);
    if (applied) {
      resultOf(
        await poster(workspace)(AS_OWNER, "apply_topology", {
          commandId: "apply",
          topology: "build",
          baseVersion: 0,
          document: TEAM,
        }),
      );
    }
    const checkProbe = async () => {
      expect(await probe()).toBe(applied);
    };
    const probeCost = await cost(checkProbe);
    expect(warm).toEqual([1, 0]);
    expect(probeCost).toEqual([applied ? 1 : 0, 0]);
    const complete = () => runInDurableObject(stub, ({ storage }) => openWorkspace(storage, { at: at.value }));
    await complete();
    const current = await cost(complete);
    expect(current).toEqual([12, 0]);
    for (const statement of ["CREATE TABLE extra (v INTEGER)", "CREATE INDEX extra_key ON extra (v)"]) {
      await runInDurableObject(stub, ({ storage }) => storage.transaction((tx) => tx.exec(statement, [])));
      expect(await cost(complete)).toEqual(current);
      expect(await cost(open)).toEqual(warm);
      expect(await cost(checkProbe)).toEqual(probeCost);
    }
    // The test step goes beyond the release that openWorkspace knows.
    // Measure its migration component and the topology probe independently.
    steps.push({ step: steps.length + 1, name: "extra", statements: [] });
    await open();
    expect(await cost(open)).toEqual(warm);
    expect(await cost(checkProbe)).toEqual(probeCost);
  },
);

it("indexes 100,000 events in one opening for a person's conversation", async () => {
  const workspace = "conversation-step";
  const stub = env.WORKSPACE.getByName(workspace);
  const at = instant(1000);
  if (!at.ok) throw new Error(at.error.code);
  const previous = SCHEMA_STEPS.slice(0, 32);
  const next = SCHEMA_STEPS.slice(0, 33);
  expect(next).toHaveLength(33);
  // Fill the real log with alternating synthetic payloads. Only the sender
  // path is inspected by the step. No projection or model reads this log.
  await runInDurableObject(stub, async ({ storage }, state) => {
    await migrate(storage, { steps: previous, at: at.value });
    for (let first = 1; first <= 100_000; first += 1000) {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i+1 FROM n WHERE i < ?)
        INSERT INTO events SELECT i, CASE WHEN i%2 THEN 'message' ELSE 'delivery' END,
          'id-'||i, 1, CASE WHEN i%2 THEN 'MessageStored' ELSE 'DeliveryCreated' END,
          4, '{"kind":"control_plane"}', 1000, 1000, 'send-'||i,
          json_object('sender',json_object('kind','person','person','viewer'),'padding',printf('%0400d',i)) FROM n`,
        first,
        first + 999,
      );
    }
  });
  const counts = await countRows(workspace);
  const start = Date.now();
  await runInDurableObject(stub, async ({ storage }) => migrate(storage, { steps: next, at: at.value }));
  // The Workers clock advances on I/O.
  await scheduler.wait(1);
  const elapsed = Date.now() - start;
  expect(elapsed).toBeLessThanOrEqual(5000);
  expect(counts.written()).toBe(50_003);
  expect(counts.read()).toBeGreaterThanOrEqual(100_000);
  await runInDurableObject(stub, async ({ storage }) => {
    await expect(migrate(storage, { steps: previous, at: at.value })).rejects.toThrow(/code holds 32/);
  });
}, 30_000);

it("reconciles on every warm open at a fixed cost per role stream, regardless of its history", async () => {
  const name = "membership-seeks";
  const workspace = workspaceId(name);
  const at = instant(1000);
  if (!workspace.ok || !at.ok) throw new Error("Invalid fixture");
  const stub = env.WORKSPACE.getByName(name);
  await runInDurableObject(stub, async ({ storage }, state) => {
    await openWorkspace(storage, { at: at.value });
    // Only the stream coordinates are read. No report runs on these synthetic events.
    state.storage.sql.exec(
      "INSERT INTO events VALUES (1,'topology','build',1,'TopologyApplied',1,'{}',1,1,'test','{}')",
    );
  });
  await runInDurableObject(stub, async ({ storage }, state) => {
    await reconcileMembership(storage, workspace.value, at.value, true);
    expect(state.storage.sql.exec("SELECT scheduled_revision FROM membership_report").one().scheduled_revision).toBe(0);
  });
  const counts = await countRows(name);
  const costs: number[][] = [];
  for (const [streams, versions] of [
    [1, 1],
    [1, 10],
    [1, 100],
    [5, 100],
  ] as const) {
    await runInDurableObject(stub, async ({ storage }, state) => {
      const sql = state.storage.sql;
      for (let n = 0; n < streams; n++) {
        const id = `role-${n}`;
        const previous = Number(
          sql.exec("SELECT count(*) AS n FROM events WHERE stream_kind='role-bindings' AND stream_id=?", id).one().n,
        );
        for (let v = previous + 1; v <= versions; v++)
          sql.exec(
            "INSERT INTO events VALUES (?,'role-bindings',?,?,'RoleBound',1,'{}',1,1,'test','{}')",
            1 + 100 * n + v,
            id,
            v,
          );
      }
      await reconcileMembership(storage, workspace.value, at.value, true);
      expect(sql.exec("SELECT scheduled_revision FROM membership_report").one().scheduled_revision).toBe(
        1 + 100 * (streams - 1) + versions,
      );
      for (const pending of [true, false]) {
        if (!pending) sql.exec("DELETE FROM due WHERE kind='membership'");
        const reads = counts.read(),
          writes = counts.written(),
          statements = counts.statements();
        await openWorkspace(storage, { at: at.value });
        await reconcileMembership(storage, workspace.value, at.value, false);
        costs.push([counts.statements() - statements, counts.read() - reads, counts.written() - writes]);
      }
    });
  }
  expect(costs).toEqual([
    [11, 21, 0],
    [11, 20, 0],
    [11, 21, 0],
    [11, 20, 0],
    [11, 21, 0],
    [11, 20, 0],
    [11, 33, 0],
    [11, 32, 0],
  ]);
});

it("reads one and forty positions with the same statements and skips completed history", async () => {
  const name = topologyName("build");
  const at = instant(4_000_000);
  if (!name.ok || !at.ok) throw new Error("Invalid tree fixture");
  const topology = name.value;
  const context = { now: at.value, newId: () => crypto.randomUUID() };
  const owner = setting(env.OWNER_PERSON_ID, "OWNER_PERSON_ID");
  const person = "viewer";
  const grant = commandId("grant-tree");
  if (!grant.ok) throw new Error("Bad test command");
  const command = {
    commandId: grant.value,
    topology,
    person,
    role: "admin" as const,
    boundBy: { kind: "person" as const, id: owner },
  };
  const statements = [];
  for (const size of [1, 40]) {
    const costs: Record<string, readonly number[]> = {};
    if (size === 40) {
      for (let i = 0; i < 9; i++) {
        const other = `tree-other-${i}`;
        resultOf(
          await poster(other)(AS_OWNER, "apply_topology", {
            commandId: "apply",
            topology,
            baseVersion: 0,
            document: TEAM,
          }),
        );
        const otherStub = env.WORKSPACE.getByName(other);
        await runDurableObjectAlarm(otherStub);
        expect(
          await runInDurableObject(otherStub, (instance) => workspaceTree(instance, { person, now: context.now })),
        ).toBeUndefined();
        await evictDurableObject(otherStub);
      }
    }
    const workspace = `tree-${size}`;
    const document = { topology, teams: { payments: { worker: { role: "worker", count: size } } } };
    const { positions } = appliedTopologyAnswer.parse(
      resultOf(
        await poster(workspace)(AS_OWNER, "apply_topology", { commandId: "apply", topology, baseVersion: 0, document }),
      ),
    );
    const stub = env.WORKSPACE.getByName(workspace);
    resultOf(
      await poster(workspace)(AS_OWNER, "apply_topology", {
        commandId: "hidden",
        topology: "hidden",
        baseVersion: 0,
        document: { ...TEAM, topology: "hidden" },
      }),
    );
    await runInDurableObject(stub, async (instance) => {
      const answer = await handle(instance.storage, { handler: bindRole, context, command });
      expect(answer.ok).toBe(true);
    });
    await runDurableObjectAlarm(stub);
    await evictDurableObject(stub);
    const count = await countRows(workspace);
    const totals = () => [count.statements(), count.read(), count.written()] as const;
    const measure = async (phase: string, read: () => Promise<void>) => {
      const [queries, rows, writes] = totals();
      await read();
      const cost = [count.statements() - queries, count.read() - rows, count.written() - writes] as const;
      expect(cost[2]).toBe(0);
      costs[phase] = cost;
      return cost;
    };
    const tree = async (phase: string, unread: number) =>
      measure(phase, async () => {
        const page = await runInDurableObject(stub, (instance) =>
          workspaceTree(instance, { person, now: context.now }),
        );
        expect(page?.topologies[0]?.positions).toHaveLength(size);
        expect(page?.topologies[0]?.positions[0]?.unread).toBe(unread);
      });
    const rpc = async (phase: string, unread: number) =>
      measure(phase, async () => {
        const page = await stub.treeFor(person);
        expect(page?.topologies.map((t) => t.name)).toEqual(["build"]);
        expect(page?.topologies[0]?.positions).toHaveLength(size);
        expect(page?.topologies[0]?.positions[0]?.unread).toBe(unread);
      });
    await rpc("rpc-cold", 0);
    await rpc("rpc-empty", 0);
    const list = async (phase: string) =>
      measure(phase, async () => {
        const result = await runInDurableObject(stub, (instance) =>
          listPositions(instance, { request: { topology, after: 0, caller: { kind: "person", id: person } }, context }),
        );
        expect(result.ok && result.value.positions.length).toBe(size);
      });
    const id = workspaceId(workspace);
    if (!id.ok) throw new Error("Invalid workspace");
    const trusted = id.value;
    await measure("open", () =>
      runInDurableObject(stub, async (instance) => {
        await openWorkspace(instance.storage, { at: context.now });
        await reconcileMembership(instance.storage, trusted, context.now, false);
      }),
    );
    const empty = await tree("empty", 0);
    statements.push(empty[0]);
    await list("list-empty");
    // Only the aggregate columns are read. A single busy mailbox must not
    // turn the rest of the page into a scan of its completed copies.
    const seed = async (state: string, n: number, offset: number) =>
      runInDurableObject(stub, async (instance) => {
        await instance.storage.transaction((tx) =>
          tx.exec(
            `WITH RECURSIVE series(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM series WHERE i<?)
        INSERT INTO inbox(sequence,delivery_id,mailbox,message_id,recipient,sender,kind,body_bytes,created_at,state)
        SELECT i+?,?||i,?,'message','{}','{}','inform',0,1,? FROM series`,
            [n, offset, state, JSON.stringify(["position", positions[0]?.id]), state],
          ),
        );
      });
    await seed("created", 100, 0);
    const busy = await tree("busy", 100);
    await list("list-busy");
    await rpc("rpc-busy", 100);
    await seed("done", 10000, 100);
    const history = await tree("history", 100);
    await list("list-history");
    await rpc("rpc-history", 100);
    if (size === 40) {
      await runInDurableObject(stub, async (instance) => {
        const plans: string[] = [];
        const storage: Storage = {
          transaction(work) {
            return instance.storage.transaction((tx) =>
              work({
                exec: tx.exec,
                async query(sql, params) {
                  const plan = await tx.query(`EXPLAIN QUERY PLAN ${sql}`, params);
                  for (const row of plan) plans.push(String(row.detail));
                  return tx.query(sql, params);
                },
              }),
            );
          },
        };
        const shown = await workspaceTree({ storage }, { person, now: context.now });
        expect(shown?.topologies.map((t) => t.name)).toEqual(["build"]);
        for (const index of ["position_list_by_topology", "sqlite_autoindex_last_heard_1", "inbox_open"])
          expect(plans.some((line) => line.startsWith("SEARCH ") && line.includes(index))).toBe(true);
        await instance.storage.transaction((tx) =>
          tx.exec("UPDATE position_list SET retired_in=2 WHERE position_id=?", [positions[0]?.id ?? ""]),
        );
      });
      await tree("retired", 100);
      await list("list-retired");
      await rpc("rpc-retired", 100);
    }
    // The private RPC checks for an applied topology and opens storage
    // before the read. Neither operation writes to this settled workspace.
    expect(costs["rpc-cold"]).toEqual([21, size === 1 ? 40 : 118, 0]);
    expect(costs["rpc-empty"]).toEqual(costs["rpc-cold"]);
    expect(costs["rpc-busy"]).toEqual([21, size === 1 ? 239 : 317, 0]);
    expect(costs["rpc-history"]).toEqual(costs["rpc-busy"]);
    if (size === 40) expect(costs["rpc-retired"]).toEqual(costs["rpc-busy"]);
    expect(costs.open).toEqual([11, 23, 0]);
    expect(costs.empty).toEqual([8, size === 1 ? 16 : 94, 0]);
    expect(costs.busy).toEqual([8, size === 1 ? 215 : 293, 0]);
    expect(costs["list-empty"]).toEqual(size === 1 ? [6, 6, 0] : [123, 45, 0]);
    expect(costs["list-busy"]).toEqual(size === 1 ? [6, 106, 0] : [123, 145, 0]);
    expect(costs["list-history"]).toEqual(costs["list-busy"]);
    if (size === 40) {
      expect(costs.retired).toEqual(costs.busy);
      expect(costs["list-retired"]).toEqual([122, 146, 0]);
    }
    expect(history[0]).toBe(empty[0]);
    expect(history[1]).toBeLessThanOrEqual(busy[1] + 10);
  }
  expect(statements[0]).toBe(statements[1]);
}, 60000);

it("bounds personal conversation reads across a sparse team history", async () => {
  const workspace = "conversation-cost";
  const stub = env.WORKSPACE.getByName(workspace);
  const post = poster(workspace);
  const document = {
    topology: "build",
    teams: { app: { desk: { role: "lead" } }, other: { desk: { role: "lead" }, peer: { role: "worker", count: 39 } } },
  };
  const { positions } = appliedTopologyAnswer.parse(
    resultOf(
      await post(AS_OWNER, "apply_topology", {
        topology: "build",
        document,
        commandId: "apply",
        baseVersion: 0,
      }),
    ),
  );
  await runDurableObjectAlarm(stub);
  const exchange = async (team: string) => {
    const position = positions.find((p) => p.key === `${team}/desk`)?.id;
    if (!position) throw new Error("Missing desk");
    const { code } = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await post(AS_OWNER, "issue_enrolment_code", {
          commandId: `issue-${team}`,
          topology: "build",
          position,
        }),
      ),
    );
    const lead = reportedInAnswer.parse(
      resultOf(await post(undefined, "report_in", { commandId: `join-${team}`, code })),
    );
    const incoming = sentAnswer.parse(
      resultOf(
        await post(`Bearer ${lead.token}`, "send", {
          commandId: `in-${team}`,
          topology: "build",
          to: { kind: "person_role", role: "owner" },
          kind: "inform",
          body: `in-${team}`,
        }),
      ),
    );
    const outgoing = sentAnswer.parse(
      resultOf(
        await post(AS_OWNER, "send", {
          commandId: `out-${team}`,
          topology: "build",
          to: { kind: "position", position },
          kind: "inform",
          body: `out-${team}`,
        }),
      ),
    );
    return { position, incoming: incoming.message, outgoing: outgoing.message };
  };
  const match = await exchange("app");
  const other = await exchange("other");
  const topology = topologyName("build");
  const path = parseTeamPath("app");
  const position = positionId(match.position);
  if (!topology.ok || !path.ok || !position.ok) throw new Error("Invalid fixture");
  const base = { caller: { kind: "person", id: setting(env.OWNER_PERSON_ID, "OWNER_PERSON_ID") }, workspace } as const;
  const selected = { ...base, topology: topology.value };
  const team = { ...selected, team: { path: path.value, descendants: false } };
  const count = await countRows(workspace);
  const costs: Record<string, number[]> = {};
  const measure = async (name: string, request: ConversationRead) => {
    const statements = count.statements(),
      reads = count.read(),
      writes = count.written();
    const result = await runInDurableObject(stub, (instance) => readConversation(instance, request));
    if (!result.ok) throw new Error(result.error.code);
    costs[name] = [count.statements() - statements, count.read() - reads, count.written() - writes];
    expect(count.written()).toBe(writes);
    return result.value;
  };
  for (const size of [0, 500, 5000]) {
    if (size) await extendHistory(size);
    const expected = size ? 50 : 4;
    expect((await measure(`all-${size}`, base)).entries).toHaveLength(expected);
    expect((await measure(`topology-${size}`, selected)).entries).toHaveLength(expected);
    const filtered = await measure(`team-${size}`, team);
    const one = await measure(`position-${size}`, { ...selected, position: position.value });
    expect(filtered.entries).toEqual(one.entries);
    if (size) {
      expect(filtered.entries).toEqual([]);
      expect(filtered.older).toBeDefined();
      expect(one.older).toBeDefined();
      if (size === 500) {
        if (!filtered.older) throw new Error("Missing boundary");
        const second = await measure("incoming", { ...team, before: filtered.older });
        expect(second.entries).toEqual([]);
        if (!second.older) throw new Error("Lost the original exchanges");
        const last = await measure("original", { ...team, before: second.older });
        expect(last.entries.map((e) => e.body)).toEqual(["in-app", "out-app"]);
        expect(last.older).toBeUndefined();
      }
    } else expect(filtered.entries.map((e) => e.body)).toEqual(["in-app", "out-app"]);
  }
  const peers = positions.filter((p) => p.key.startsWith("other/peer-"));
  expect(peers).toHaveLength(39);
  for (const peer of peers)
    resultOf(
      await post(AS_OWNER, "send", {
        commandId: peer.id,
        topology: "build",
        to: { kind: "position", position: peer.id },
        kind: "inform",
        body: "Another desk",
      }),
    );
  const wide = await measure("distinct", team);
  expect(wide.entries).toEqual([]);
  expect(wide.older).toBeDefined();
  expect(costs).toEqual({
    distinct: [14, 2125, 0],
    incoming: [14, 1521, 0],
    original: [12, 30, 0],
    "all-0": [15, 32, 0],
    "topology-0": [15, 32, 0],
    "team-0": [12, 30, 0],
    "position-0": [11, 24, 0],
    "all-500": [106, 608, 0],
    "topology-500": [106, 608, 0],
    "team-500": [14, 2008, 0],
    "position-500": [13, 2005, 0],
    "all-5000": [106, 608, 0],
    "topology-5000": [106, 608, 0],
    "team-5000": [14, 2008, 0],
    "position-5000": [13, 2005, 0],
  });

  // Clone only the records read by this query. Actual sends above provide
  // valid envelopes and delivery states for both directions.
  async function extendHistory(end: number) {
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      for (let start = end === 500 ? 1 : 501; start <= end; start += 500) {
        for (const [side, source] of [
          ["in", other.incoming],
          ["out", other.outgoing],
        ] as const) {
          const numbers = `WITH RECURSIVE n(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i+1 FROM n WHERE i<?)`;
          const args = [start, start + 499, source] as const;
          sql.exec(
            `${numbers} INSERT INTO events (stream_kind,stream_id,stream_version,type,v,asserted_by,occurred_at,recorded_at,command_id,payload)
            SELECT stream_kind,'${side}-'||i,1,type,v,asserted_by,occurred_at,recorded_at,'${side}-'||i,
              json_set(payload,'$.deliveries[0].delivery','copy-${side}-'||i)
            FROM events CROSS JOIN n WHERE stream_kind='message' AND stream_id=? AND stream_version=1`,
            ...args,
          );
          sql.exec(
            `${numbers} INSERT INTO events (stream_kind,stream_id,stream_version,type,v,asserted_by,occurred_at,recorded_at,command_id,payload)
            SELECT stream_kind,'copy-${side}-'||i,1,type,v,asserted_by,occurred_at,recorded_at,'${side}-'||i,
              json_set(payload,'$.message','${side}-'||i)
            FROM events CROSS JOIN n WHERE sequence=(SELECT sequence FROM inbox WHERE message_id=? LIMIT 1)`,
            ...args,
          );
          sql.exec(
            `${numbers} INSERT INTO inbox (sequence,delivery_id,mailbox,message_id,recipient,sender,kind,body_bytes,reference,created_at,state,relied,receipt_generation,sender_mailbox,sender_generation,recipient_generation,collect_by)
            SELECT e.sequence,e.stream_id,b.mailbox,'${side}-'||i,b.recipient,b.sender,b.kind,b.body_bytes,b.reference,b.created_at,b.state,b.relied,b.receipt_generation,b.sender_mailbox,b.sender_generation,b.recipient_generation,b.collect_by
            FROM n JOIN events e ON e.stream_kind='delivery' AND e.stream_id='copy-${side}-'||i AND e.stream_version=1
            CROSS JOIN inbox b WHERE b.sequence=(SELECT sequence FROM inbox WHERE message_id=? LIMIT 1)`,
            ...args,
          );
          sql.exec(
            `${numbers} INSERT INTO message_bodies SELECT '${side}-'||i,body,recorded_at FROM message_bodies CROSS JOIN n WHERE message_id=?`,
            ...args,
          );
          sql.exec(`${numbers} INSERT INTO message_others SELECT '${side}-'||i,0 FROM n`, start, start + 499);
        }
      }
    });
  }
}, 60000);
