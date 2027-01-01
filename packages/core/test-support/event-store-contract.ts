import { describe, expect, it } from "vitest";
import { type AssertedBy, type CommandId, commandId, type NewEvent, type StreamRef } from "../src/event/event.ts";
import { appendEvents, openEventStore, readLog, readStream } from "../src/event-store/event-store.ts";
import { SCHEMA_STEPS } from "../src/event-store/schema.ts";
import type { JsonObject } from "../src/json/json.ts";
import type { Result } from "../src/result/result.ts";
import { type MigrationStep, migrate } from "../src/storage/migrations.ts";
import type { SqlValue, Storage, StorageRow } from "../src/storage/storage.ts";
import { type Instant, instant } from "../src/time/time.ts";
import { olderMigrations } from "./older-migrations.ts";

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const OPENED_AT: Instant = made(instant(1_000));
const OCCURRED_AT: Instant = made(instant(1_500));
const RECORDED_AT: Instant = made(instant(2_000));
const LATER: Instant = made(instant(3_000));
const COMMAND: CommandId = made(commandId("cmd-1"));

// Half of a surrogate pair. SQLite stores it as U+FFFD in a text column.
const LONE_SURROGATE = "a\ud800b";

const ALPHA: StreamRef = { kind: "position", id: "alpha" };
const BETA: StreamRef = { kind: "position", id: "beta" };

function event(stream: StreamRef, name: string, payload: JsonObject = { name }): NewEvent {
  return {
    type: "PositionCreated",
    v: 1,
    stream,
    assertedBy: { kind: "control_plane" },
    occurredAt: OCCURRED_AT,
    commandId: COMMAND,
    payload,
  };
}

async function opened(open: () => Storage): Promise<Storage> {
  const storage = open();
  await openEventStore(storage, { at: OPENED_AT });
  return storage;
}

function append(
  storage: Storage,
  stream: StreamRef,
  expectedVersion: number,
  events: readonly NewEvent[],
  recordedAt: Instant = RECORDED_AT,
): ReturnType<typeof appendEvents> {
  return storage.transaction((tx) => appendEvents(tx, { stream, expectedVersion, recordedAt, events }));
}

function wholeLog(storage: Storage): ReturnType<typeof readLog> {
  return storage.transaction((tx) => readLog(tx, { after: 0, limit: 1_000 }));
}

function rows(storage: Storage, sql: string): Promise<readonly StorageRow[]> {
  return storage.transaction((tx) => tx.query(sql, []));
}

const SCHEMA_SQL = "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name";
const RECORDED_SQL = "SELECT step, name, statements, applied_at FROM schema_migrations ORDER BY step";
const RAW_SQL = "SELECT * FROM events ORDER BY sequence";

// A step after the core's own, as a later change would add.
const NEXT_STEP = SCHEMA_STEPS.length + 1;
const NOTE_STEP: MigrationStep = {
  step: NEXT_STEP,
  name: "note",
  statements: ["CREATE TABLE note (id TEXT PRIMARY KEY)", "CREATE INDEX note_id ON note (id)"],
};

// A row of the events table as the store would write it, for the tests that
// write one behind the store's back.
const VALID_ROW = {
  sequence: 1,
  stream_kind: "position",
  stream_id: "alpha",
  stream_version: 1,
  type: "PositionCreated",
  v: 1,
  asserted_by: '{"kind":"control_plane"}',
  occurred_at: 1_500,
  recorded_at: 2_000,
  command_id: "cmd-1",
  payload: '{"name":"a"}',
} as const satisfies Record<string, SqlValue>;

function insertRaw(storage: Storage, row: Readonly<Record<keyof typeof VALID_ROW, SqlValue>>): Promise<void> {
  return storage.transaction((tx) =>
    tx.exec(
      "INSERT INTO events (sequence, stream_kind, stream_id, stream_version, type, v, asserted_by, occurred_at, recorded_at, command_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        row.sequence,
        row.stream_kind,
        row.stream_id,
        row.stream_version,
        row.type,
        row.v,
        row.asserted_by,
        row.occurred_at,
        row.recorded_at,
        row.command_id,
        row.payload,
      ],
    ),
  );
}

/**
 * Tests the event store and its schema migrations over any implementation of
 * the storage interface. The storage under test is passed in, and `open` must
 * return a new, empty one on every call, so the same tests can later run
 * against a real Durable Object in the host package.
 */
export function describeEventStoreContract(name: string, open: () => Storage): void {
  describe(`${name}: schema migrations`, () => {
    it("records each step it runs, with its statements and the time", async () => {
      const storage = await opened(open);

      expect(await rows(storage, RECORDED_SQL)).toEqual(
        SCHEMA_STEPS.map((step) => ({
          step: step.step,
          name: step.name,
          statements: JSON.stringify(step.statements),
          applied_at: OPENED_AT,
        })),
      );
      expect(SCHEMA_STEPS.map((step) => step.step)).toEqual(SCHEMA_STEPS.map((_step, index) => index + 1));
    });

    it("upgrades a populated step 33 without scheduling a membership report and refuses the old opener", async () => {
      const storage = open();
      const earlier = { steps: SCHEMA_STEPS.slice(0, 33), at: OPENED_AT };
      await migrate(storage, earlier);
      const stream = { kind: "role-bindings", id: "build" };
      const actor = { kind: "control_plane" } as const;
      made(
        await append(storage, stream, 0, [
          {
            type: "RoleBound",
            v: 1,
            stream,
            commandId: COMMAND,
            assertedBy: actor,
            occurredAt: OCCURRED_AT,
            payload: { person: "owner", role: "owner", boundBy: actor },
          },
        ]),
      );
      await storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind,stream_id,due_at) VALUES (?,?,?)", ["existing", "build", RECORDED_AT]),
      );
      const history = await rows(storage, RECORDED_SQL);
      const events = await wholeLog(storage);
      const due = await rows(storage, "SELECT * FROM due");
      const report = "SELECT * FROM membership_report";
      expect(history).toHaveLength(33);
      expect(await rows(storage, "SELECT name FROM sqlite_schema WHERE name='membership_report'")).toEqual([]);
      await openEventStore(storage, { at: LATER });
      expect(await rows(storage, report)).toEqual([]);
      expect((await rows(storage, RECORDED_SQL)).slice(0, 33)).toEqual(history);
      await expect(migrate(storage, earlier)).rejects.toThrow(/code holds 33/);
      await openEventStore(storage, { at: LATER });
      expect(await wholeLog(storage)).toEqual(events);
      expect(await rows(storage, "SELECT * FROM due")).toEqual(due);
      expect(await rows(storage, report)).toEqual([]);
    });

    it("keeps step 33 usable if recording the step 34 summary fails after creating the table", async () => {
      const storage = open();
      const earlier = { steps: SCHEMA_STEPS.slice(0, 33), at: OPENED_AT };
      await migrate(storage, earlier);
      made(await append(storage, ALPHA, 0, [event(ALPHA, "existing")]));
      const events = await wholeLog(storage);
      const ledger = await rows(storage, RECORDED_SQL);
      const summary = await rows(storage, "SELECT * FROM migration_summary");
      await storage.transaction((tx) =>
        tx.exec(
          "CREATE TRIGGER stop_upgrade BEFORE INSERT ON migration_summary WHEN NEW.steps = 34 BEGIN SELECT RAISE(ABORT, 'interrupted upgrade'); END",
          [],
        ),
      );
      const upgrade = { steps: SCHEMA_STEPS.slice(0, 34), at: LATER };
      await expect(migrate(storage, upgrade)).rejects.toThrow(/interrupted upgrade/);
      expect(await rows(storage, "SELECT name FROM sqlite_schema WHERE name='membership_report'")).toEqual([]);
      expect(await rows(storage, RECORDED_SQL)).toEqual(ledger);
      expect(await rows(storage, "SELECT * FROM migration_summary")).toEqual(summary);
      await migrate(storage, earlier);
      expect(await wholeLog(storage)).toEqual(events);
      await storage.transaction((tx) => tx.exec("DROP TRIGGER stop_upgrade", []));
      await migrate(storage, upgrade);
      expect(await rows(storage, "SELECT * FROM membership_report")).toEqual([]);
      await expect(migrate(storage, earlier)).rejects.toThrow(/code holds 33/);
    });

    it("allows one workspace name and a nonnegative scheduled role revision, including zero", async () => {
      const storage = await opened(open);
      const insert = (id: number, workspace: SqlValue, revision: SqlValue) =>
        storage.transaction((tx) =>
          tx.exec("INSERT INTO membership_report (only,workspace,scheduled_revision) VALUES (?,?,?)", [
            id,
            workspace,
            revision,
          ]),
        );
      await expect(insert(2, "shop", 0)).rejects.toThrow();
      await expect(insert(1, null, 0)).rejects.toThrow();
      await expect(insert(1, "", 0)).rejects.toThrow();
      await expect(insert(1, new Uint8Array([65]), 0)).rejects.toThrow();
      await expect(insert(1, "shop", null)).rejects.toThrow();
      await expect(insert(1, "shop", -1)).rejects.toThrow();
      await expect(insert(1, "shop", 1.5)).rejects.toThrow();
      await insert(1, "shop", 0);
      await expect(insert(1, "studio", 1)).rejects.toThrow();
      await openEventStore(storage, { at: LATER });
      expect(await rows(storage, "SELECT * FROM membership_report")).toEqual([
        { only: 1, workspace: "shop", scheduled_revision: 0 },
      ]);
      await storage.transaction((tx) =>
        tx.exec("UPDATE membership_report SET scheduled_revision = 7 WHERE only = 1", []),
      );
      expect(await rows(storage, "SELECT scheduled_revision FROM membership_report")).toEqual([
        { scheduled_revision: 7 },
      ]);
    });

    it("changes nothing when the store is opened a second time", async () => {
      const storage = await opened(open);
      const schema = await rows(storage, SCHEMA_SQL);
      const recorded = await rows(storage, RECORDED_SQL);

      await openEventStore(storage, { at: LATER });

      expect(await rows(storage, SCHEMA_SQL)).toEqual(schema);
      expect(await rows(storage, RECORDED_SQL)).toEqual(recorded);
    });

    it("opens a store written by the core's steps after a step is added, keeping its events", async () => {
      const storage = await opened(open);
      const written = await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b")]);

      await migrate(storage, { steps: [...SCHEMA_STEPS, NOTE_STEP], at: LATER });

      expect(await rows(storage, "SELECT step, name, applied_at FROM schema_migrations ORDER BY step")).toEqual([
        ...SCHEMA_STEPS.map(({ step, name }) => ({ step, name, applied_at: OPENED_AT })),
        { step: NEXT_STEP, name: "note", applied_at: LATER },
      ]);
      expect(await rows(storage, "SELECT id FROM note")).toEqual([]);
      expect(await wholeLog(storage)).toEqual(written.ok && written.value);
      const more = await append(storage, ALPHA, 2, [event(ALPHA, "c")]);
      expect(more.ok && more.value.map((stored) => [stored.streamVersion, stored.sequence])).toEqual([[3, 3]]);
    });

    it("runs the steps a store is missing in one transaction: when one fails, none is kept", async () => {
      const storage = open();
      const failing: MigrationStep = {
        step: NEXT_STEP,
        name: "broken",
        statements: ["CREATE TABLE note (id TEXT PRIMARY KEY)", "CREATE TABLE note (id TEXT PRIMARY KEY)"],
      };

      await expect(migrate(storage, { steps: [...SCHEMA_STEPS, failing], at: OPENED_AT })).rejects.toThrow(/note/);

      expect(await rows(storage, SCHEMA_SQL)).toEqual([]);
    });

    it("throws when a recorded step's statements differ from the code's", async () => {
      const storage = await opened(open);
      const edited = SCHEMA_STEPS.map((step) => ({ ...step, statements: [...step.statements, "SELECT 1"] }));

      await expect(migrate(storage, { steps: edited, at: LATER })).rejects.toThrow(/step 1 \(events\) differs/);
    });

    it("throws when a recorded step's name differs from the code's", async () => {
      const storage = await opened(open);
      const renamed = SCHEMA_STEPS.map((step) => ({ ...step, name: "renamed" }));

      await expect(migrate(storage, { steps: renamed, at: LATER })).rejects.toThrow(/step 1 \(renamed\) differs/);
    });

    it("upgrades a legacy ledger and repairs a missing or mismatched summary without changing history", async () => {
      const storage = await opened(open);
      const summary = "SELECT format, steps, digest FROM migration_summary";
      const original = await rows(storage, summary);
      expect(original).toEqual([
        { format: 1, steps: SCHEMA_STEPS.length, digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      ]);
      const ledger = await rows(storage, RECORDED_SQL);
      for (const change of [
        "DROP TABLE migration_summary",
        "DELETE FROM migration_summary",
        "UPDATE migration_summary SET format = 2",
        "UPDATE migration_summary SET steps = 0",
        "UPDATE migration_summary SET digest = 'wrong'",
      ]) {
        await storage.transaction((tx) => tx.exec(change, []));
        await openEventStore(storage, { at: LATER });
        expect(await rows(storage, summary)).toEqual(original);
        // A release that reads only the ledger sees exactly the same steps.
        expect(await rows(storage, RECORDED_SQL)).toEqual(ledger);
      }
    });

    it("still compares the ledger on a summary miss and rolls the failed refresh back", async () => {
      const storage = await opened(open);
      await storage.transaction(async (tx) => {
        await tx.exec("UPDATE migration_summary SET steps = ?", [NEXT_STEP]);
        await tx.exec("UPDATE schema_migrations SET name = ? WHERE step = ?", ["changed", 1]);
      });
      await expect(openEventStore(storage, { at: LATER })).rejects.toThrow(/step 1 \(events\) differs/);
      expect(await rows(storage, "SELECT steps FROM migration_summary")).toEqual([{ steps: NEXT_STEP }]);
    });

    it("bootstraps a pre-summary prefix with its original times and runs only the suffix", async () => {
      const storage = open();
      const prefix = SCHEMA_STEPS.slice(0, 1);
      await migrate(storage, { steps: prefix, at: OPENED_AT });
      await storage.transaction((tx) => olderMigrations(tx, 2));
      await openEventStore(storage, { at: LATER });
      expect(await rows(storage, RECORDED_SQL)).toEqual(
        SCHEMA_STEPS.map((step) => ({
          step: step.step,
          name: step.name,
          statements: JSON.stringify(step.statements),
          applied_at: step.step === 1 ? OPENED_AT : LATER,
        })),
      );
      await expect(migrate(storage, { steps: prefix, at: LATER })).rejects.toThrow(/code holds 1/);
    });

    it("rejects an interior gap in a legacy ledger before running a missing step", async () => {
      const storage = await opened(open);
      await storage.transaction(async (tx) => {
        await olderMigrations(tx, NEXT_STEP);
        await tx.exec("UPDATE schema_migrations SET step = ? WHERE step = ?", [NEXT_STEP, NEXT_STEP - 1]);
      });
      await expect(openEventStore(storage, { at: LATER })).rejects.toThrow(`Migration step ${NEXT_STEP - 1} (`);
    });

    it.each([
      ["edited ledger", /step 1 \(events\) differs/],
      ["short ledger", /Incomplete migration history/],
      ["interrupted refresh", /Interrupted refresh/],
    ] as const)("rolls back a suffix and the summary together on %s", async (failure, expected) => {
      const storage = await opened(open);
      const summary = "SELECT * FROM migration_summary";
      const original = await rows(storage, summary);
      const ledger = await rows(storage, RECORDED_SQL);
      const broken: Storage = {
        transaction: (work) =>
          storage.transaction((tx) =>
            work({
              query: (sql, args) => tx.query(sql, args),
              exec: async (sql, args) => {
                if (sql.startsWith("INSERT INTO schema_migrations")) {
                  if (failure === "short ledger") return;
                  if (failure === "edited ledger")
                    await tx.exec("UPDATE schema_migrations SET name = ? WHERE step = ?", ["changed", 1]);
                }
                await tx.exec(sql, args);
                if (failure === "interrupted refresh" && sql.startsWith("INSERT INTO migration_summary"))
                  throw new Error("Interrupted refresh");
              },
            }),
          ),
      };
      const options = { steps: [...SCHEMA_STEPS, NOTE_STEP], at: LATER };
      await expect(migrate(broken, options)).rejects.toThrow(expected);
      expect(await rows(storage, summary)).toEqual(original);
      expect(await rows(storage, RECORDED_SQL)).toEqual(ledger);
      expect(await rows(storage, "SELECT name FROM sqlite_schema WHERE name = 'note'")).toEqual([]);
      await migrate(storage, options);
      expect(await rows(storage, summary)).toMatchObject([{ steps: NEXT_STEP }]);
    });

    it("throws when storage records a step the code does not hold", async () => {
      const storage = open();
      await migrate(storage, { steps: [...SCHEMA_STEPS, NOTE_STEP], at: OPENED_AT });

      await expect(openEventStore(storage, { at: LATER })).rejects.toThrow(`records ${NEXT_STEP} migration steps`);
    });

    it("throws when the steps are not numbered from 1 in order, and runs none", async () => {
      const storage = open();

      await expect(migrate(storage, { steps: [{ ...NOTE_STEP, step: 2 }], at: OPENED_AT })).rejects.toThrow(
        /numbered from 1/,
      );
      await expect(
        migrate(storage, { steps: [...SCHEMA_STEPS, { ...NOTE_STEP, step: NEXT_STEP + 1 }], at: OPENED_AT }),
      ).rejects.toThrow(/numbered from 1/);
      expect(await rows(storage, SCHEMA_SQL)).toEqual([]);
    });
  });

  describe(`${name}: event store`, () => {
    it("gives the first events of a stream versions from 1 and the log's next sequence numbers", async () => {
      const storage = await opened(open);

      const appended = await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b")]);

      expect(appended).toEqual({
        ok: true,
        value: [
          { ...event(ALPHA, "a"), streamVersion: 1, sequence: 1, recordedAt: RECORDED_AT },
          { ...event(ALPHA, "b"), streamVersion: 2, sequence: 2, recordedAt: RECORDED_AT },
        ],
      });
    });

    it("continues a stream from its current version", async () => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b")]);

      const appended = await append(storage, ALPHA, 2, [event(ALPHA, "c"), event(ALPHA, "d")], LATER);

      expect(appended.ok && appended.value.map((stored) => [stored.streamVersion, stored.sequence])).toEqual([
        [3, 3],
        [4, 4],
      ]);
      expect(appended.ok && appended.value.map((stored) => stored.recordedAt)).toEqual([LATER, LATER]);
    });

    it("returns the events as they are read back", async () => {
      const storage = await opened(open);
      const asserted: readonly AssertedBy[] = [
        { kind: "control_plane" },
        { kind: "position", id: "p1" },
        { kind: "person", id: "u1" },
        { kind: "provider", id: "acme" },
      ];
      const events = asserted.map(
        (assertedBy, index): NewEvent => ({
          type: `Reported${index}`,
          v: index + 1,
          stream: ALPHA,
          assertedBy,
          occurredAt: made(instant(-5 + index)),
          commandId: made(commandId(`cmd-${index}`)),
          payload: { index, nested: { list: [1, "two", null, true, { deep: [] }], none: null }, é: "ü\n\u0000" },
        }),
      );

      const appended = await append(storage, ALPHA, 0, events);

      const read = await storage.transaction((tx) => readStream(tx, ALPHA));
      expect(read).toEqual(
        events.map((e, index) => ({ ...e, streamVersion: index + 1, sequence: index + 1, recordedAt: RECORDED_AT })),
      );
      expect(appended).toEqual({ ok: true, value: read });
    });

    it("keeps a payload key named constructor or toString as an ordinary key", async () => {
      const storage = await opened(open);
      const payload = { constructor: "c", toString: "t", hasOwnProperty: 1 };

      await append(storage, ALPHA, 0, [event(ALPHA, "a", payload)]);

      const [read] = await storage.transaction((tx) => readStream(tx, ALPHA));
      expect(Object.entries(read?.payload ?? {})).toEqual(Object.entries(payload));
    });

    it.each([
      ["behind the stream", 1],
      ["ahead of the stream", 3],
      ["zero, for a stream that exists", 0],
    ])("refuses an expected version %s, and writes nothing", async (_name, expectedVersion) => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b")]);
      const before = await rows(storage, RAW_SQL);

      const appended = await append(storage, ALPHA, expectedVersion, [event(ALPHA, "c")]);

      expect(appended).toEqual({
        ok: false,
        error: { code: "stream_version_conflict", stream: ALPHA, expectedVersion, actualVersion: 2 },
      });
      expect(await rows(storage, RAW_SQL)).toEqual(before);
    });

    it("refuses an expected version above zero for a stream that does not exist", async () => {
      const storage = await opened(open);

      const appended = await append(storage, ALPHA, 1, [event(ALPHA, "a")]);

      expect(appended).toEqual({
        ok: false,
        error: { code: "stream_version_conflict", stream: ALPHA, expectedVersion: 1, actualVersion: 0 },
      });
      expect(await rows(storage, RAW_SQL)).toEqual([]);
    });

    it("treats an empty list as a no-op that returns ok, whatever the expected version", async () => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a")]);
      const before = await rows(storage, RAW_SQL);

      expect(await append(storage, ALPHA, 1, [])).toEqual({ ok: true, value: [] });
      expect(await append(storage, ALPHA, 7, [])).toEqual({ ok: true, value: [] });
      expect(await rows(storage, RAW_SQL)).toEqual(before);
    });

    it("keeps each stream's own versions when two streams interleave in the log", async () => {
      const storage = await opened(open);

      await append(storage, ALPHA, 0, [event(ALPHA, "a1")]);
      await append(storage, BETA, 0, [event(BETA, "b1"), event(BETA, "b2")]);
      await append(storage, ALPHA, 1, [event(ALPHA, "a2")]);
      await append(storage, BETA, 2, [event(BETA, "b3")]);

      const log = await wholeLog(storage);
      expect(
        log.map((stored) => [stored.sequence, stored.stream.id, stored.streamVersion, stored.payload.name]),
      ).toEqual([
        [1, "alpha", 1, "a1"],
        [2, "beta", 1, "b1"],
        [3, "beta", 2, "b2"],
        [4, "alpha", 2, "a2"],
        [5, "beta", 3, "b3"],
      ]);
      const alpha = await storage.transaction((tx) => readStream(tx, ALPHA));
      const beta = await storage.transaction((tx) => readStream(tx, BETA));
      expect(alpha.map((stored) => [stored.streamVersion, stored.payload.name])).toEqual([
        [1, "a1"],
        [2, "a2"],
      ]);
      expect(beta.map((stored) => [stored.streamVersion, stored.payload.name])).toEqual([
        [1, "b1"],
        [2, "b2"],
        [3, "b3"],
      ]);
    });

    it("tells streams apart by kind as well as id", async () => {
      const storage = await opened(open);
      const sameIdOtherKind: StreamRef = { kind: "assignment", id: ALPHA.id };

      await append(storage, ALPHA, 0, [event(ALPHA, "position")]);
      const appended = await append(storage, sameIdOtherKind, 0, [event(sameIdOtherKind, "assignment")]);

      expect(appended.ok && appended.value.map((stored) => [stored.streamVersion, stored.sequence])).toEqual([[1, 2]]);
      const read = await storage.transaction((tx) => readStream(tx, sameIdOtherKind));
      expect(read.map((stored) => stored.payload.name)).toEqual(["assignment"]);
    });

    it("reads a stream in stream order, and nothing for a stream that does not exist", async () => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b"), event(ALPHA, "c")]);

      const read = await storage.transaction((tx) => readStream(tx, ALPHA));
      const none = await storage.transaction((tx) => readStream(tx, BETA));

      expect(read.map((stored) => [stored.streamVersion, stored.payload.name])).toEqual([
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ]);
      expect(none).toEqual([]);
    });

    it("keeps text outside the basic plane, in every text column", async () => {
      const storage = await opened(open);
      const stream: StreamRef = { kind: "kind-\u{1F600}", id: "id-\u{1F600}" };
      const emoji: NewEvent = {
        ...event(stream, "a", { "key-\u{1F600}": "value-\u{1F600}" }),
        type: "Type\u{1F600}",
        assertedBy: { kind: "person", id: "person-\u{1F600}" },
      };

      const appended = await append(storage, stream, 0, [emoji]);

      const read = await storage.transaction((tx) => readStream(tx, stream));
      expect(read).toEqual([{ ...emoji, streamVersion: 1, sequence: 1, recordedAt: RECORDED_AT }]);
      expect(appended).toEqual({ ok: true, value: read });
    });

    it("reads back a payload string or key that holds a lone surrogate unchanged", async () => {
      const storage = await opened(open);
      const payload = { text: LONE_SURROGATE, [LONE_SURROGATE]: [LONE_SURROGATE] };

      await append(storage, ALPHA, 0, [event(ALPHA, "a", payload)]);

      const [read] = await storage.transaction((tx) => readStream(tx, ALPHA));
      expect(read?.payload).toEqual(payload);
      expect(Object.keys(read?.payload ?? {})).toEqual(["text", LONE_SURROGATE]);
    });

    it("appends and reads inside one transaction, as a handler will", async () => {
      const storage = await opened(open);

      const read = await storage.transaction(async (tx) => {
        const before = await readStream(tx, ALPHA);
        await appendEvents(tx, {
          stream: ALPHA,
          expectedVersion: before.length,
          recordedAt: RECORDED_AT,
          events: [event(ALPHA, "a")],
        });
        return readStream(tx, ALPHA);
      });

      expect(read.map((stored) => stored.streamVersion)).toEqual([1]);
    });

    it("reads the whole log when it holds exactly the limit", async () => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b"), event(ALPHA, "c")]);

      const page = await storage.transaction((tx) => readLog(tx, { after: 0, limit: 3 }));

      expect(page.map((stored) => stored.sequence)).toEqual([1, 2, 3]);
    });

    it("stops at the limit when the log holds one more, and goes on from the cursor", async () => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b")]);
      await append(storage, BETA, 0, [event(BETA, "c"), event(BETA, "d")]);

      const first = await storage.transaction((tx) => readLog(tx, { after: 0, limit: 3 }));
      const second = await storage.transaction((tx) => readLog(tx, { after: 3, limit: 3 }));
      const third = await storage.transaction((tx) => readLog(tx, { after: 4, limit: 3 }));

      expect(first.map((stored) => [stored.sequence, stored.payload.name])).toEqual([
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ]);
      expect(second.map((stored) => [stored.sequence, stored.payload.name])).toEqual([[4, "d"]]);
      expect(third).toEqual([]);
    });

    it("reads one event with a limit of one, and refuses a limit below one", async () => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b")]);

      const one = await storage.transaction((tx) => readLog(tx, { after: 0, limit: 1 }));

      expect(one.map((stored) => stored.sequence)).toEqual([1]);
      for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(storage.transaction((tx) => readLog(tx, { after: 0, limit }))).rejects.toThrow(RangeError);
      }
    });

    it("reads from the start with a cursor of zero, and refuses a cursor below zero", async () => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a")]);

      const all = await storage.transaction((tx) => readLog(tx, { after: 0, limit: 10 }));

      expect(all.map((stored) => stored.sequence)).toEqual([1]);
      for (const after of [-1, 0.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
        await expect(storage.transaction((tx) => readLog(tx, { after, limit: 10 }))).rejects.toThrow(RangeError);
      }
    });
  });

  describe(`${name}: the events table is append-only`, () => {
    it.each([
      ["UPDATE", "UPDATE events SET payload = '{}' WHERE sequence = 1", /UPDATE refused/],
      ["UPDATE of every row", "UPDATE events SET v = 2", /UPDATE refused/],
      ["DELETE", "DELETE FROM events WHERE sequence = 1", /DELETE refused/],
      ["DELETE of every row", "DELETE FROM events", /DELETE refused/],
      [
        "INSERT OR REPLACE over a sequence number",
        `INSERT OR REPLACE INTO events (sequence, stream_kind, stream_id, stream_version, type, v, asserted_by, occurred_at, recorded_at, command_id, payload)
         VALUES (1, 'position', 'gamma', 1, 'X', 1, '{"kind":"control_plane"}', 0, 0, 'c', '{}')`,
        /may not replace/,
      ],
      [
        "INSERT OR REPLACE over a stream version",
        `INSERT OR REPLACE INTO events (sequence, stream_kind, stream_id, stream_version, type, v, asserted_by, occurred_at, recorded_at, command_id, payload)
         VALUES (9, 'position', 'alpha', 2, 'X', 1, '{"kind":"control_plane"}', 0, 0, 'c', '{}')`,
        /may not replace/,
      ],
    ])("refuses %s, and keeps every row", async (_name, sql, message) => {
      const storage = await opened(open);
      await append(storage, ALPHA, 0, [event(ALPHA, "a"), event(ALPHA, "b")]);
      const before = await rows(storage, RAW_SQL);

      await expect(storage.transaction((tx) => tx.exec(sql, []))).rejects.toThrow(message);

      expect(await rows(storage, RAW_SQL)).toEqual(before);
      expect(before).toHaveLength(2);
    });

    it("refuses a plain INSERT at a stored event's stream version or sequence number", async () => {
      const storage = await opened(open);
      await insertRaw(storage, VALID_ROW);

      await expect(insertRaw(storage, { ...VALID_ROW, sequence: 2 })).rejects.toThrow(/may not replace/);
      await expect(insertRaw(storage, { ...VALID_ROW, stream_version: 2 })).rejects.toThrow(/may not replace/);
      expect(await rows(storage, RAW_SQL)).toEqual([VALID_ROW]);
    });

    // The trigger above answers first, so the constraint is read from the
    // schema: it is what keeps a stream's versions unique if the trigger goes.
    it("holds a uniqueness constraint on stream kind, stream id and stream version", async () => {
      const storage = await opened(open);

      const columns = await rows(
        storage,
        `SELECT indexes."unique" AS is_unique, indexes.origin AS origin, columns.seqno AS seqno, columns.name AS name
         FROM pragma_index_list('events') AS indexes, pragma_index_info(indexes.name) AS columns
         ORDER BY indexes.name, columns.seqno`,
      );

      expect(columns).toEqual([
        // Step 33 adds person_sent. SQLite reports a null column name for
        // its sender expression. Neither key participates in uniqueness.
        { is_unique: 0, origin: "c", seqno: 0, name: null },
        { is_unique: 0, origin: "c", seqno: 1, name: "sequence" },
        { is_unique: 1, origin: "u", seqno: 0, name: "stream_kind" },
        { is_unique: 1, origin: "u", seqno: 1, name: "stream_id" },
        { is_unique: 1, origin: "u", seqno: 2, name: "stream_version" },
      ]);
    });
  });

  describe(`${name}: a stored row that does not parse`, () => {
    it("reads a row written behind the store's back when it is valid", async () => {
      const storage = await opened(open);
      await insertRaw(storage, VALID_ROW);

      const read = await storage.transaction((tx) => readStream(tx, ALPHA));

      expect(read).toEqual([{ ...event(ALPHA, "a"), streamVersion: 1, sequence: 1, recordedAt: RECORDED_AT }]);
    });

    it.each<[string, Partial<Record<keyof typeof VALID_ROW, SqlValue>>]>([
      ["a sequence number of zero", { sequence: 0 }],
      ["a stream version of zero", { stream_version: 0 }],
      ["a stream version that is not an integer", { stream_version: 1.5 }],
      ["an empty type", { type: "" }],
      ["a version of zero", { v: 0 }],
      ["a version that is not an integer", { v: 1.5 }],
      ["a version stored as text", { v: "one" }],
      ["an asserter that is not JSON", { asserted_by: "control_plane" }],
      ["an asserter of an unknown kind", { asserted_by: '{"kind":"session","id":"s1"}' }],
      ["an asserter with no id", { asserted_by: '{"kind":"position"}' }],
      ["an asserter with an empty id", { asserted_by: '{"kind":"person","id":""}' }],
      ["an asserter with an extra key", { asserted_by: '{"kind":"control_plane","id":"x"}' }],
      ["a time of occurrence that is not an integer", { occurred_at: 1.5 }],
      ["a time of recording that is not an integer", { recorded_at: 1.5 }],
      ["a time stored as text", { recorded_at: "noon" }],
      ["a command id that is not an id", { command_id: "has space" }],
      ["an empty command id", { command_id: "" }],
      ["a payload that is not JSON", { payload: "{name: a}" }],
      ["a payload cut short", { payload: '{"name":"a"' }],
      ["a payload that is an array", { payload: "[1]" }],
      ["a payload that is null", { payload: "null" }],
      ["a payload with a __proto__ key", { payload: '{"name":"a","__proto__":{"admin":true}}' }],
      ["a payload with a nested __proto__ key", { payload: '{"list":[{"__proto__":1}]}' }],
      ["a payload stored as bytes", { payload: new Uint8Array([123, 125]) }],
    ])("throws on %s, from the stream and from the log", async (_name, corruption) => {
      const storage = await opened(open);
      await insertRaw(storage, { ...VALID_ROW, ...corruption });

      await expect(storage.transaction((tx) => readStream(tx, ALPHA))).rejects.toThrow(/event row does not parse/);
      // Sequence 0 sits before any cursor, so the log is read only when the row is in it.
      if (corruption.sequence === undefined) {
        await expect(wholeLog(storage)).rejects.toThrow(/event row does not parse/);
      }
    });

    it("says so when a JSON column does not hold JSON text", async () => {
      const payload = await opened(open);
      await insertRaw(payload, { ...VALID_ROW, payload: "{name: a}" });
      const assertedBy = await opened(open);
      await insertRaw(assertedBy, { ...VALID_ROW, asserted_by: "control_plane" });

      await expect(wholeLog(payload)).rejects.toThrow(/payload\n.*not JSON text|not JSON text\n.*payload/);
      await expect(wholeLog(assertedBy)).rejects.toThrow(/asserted_by\n.*not JSON text|not JSON text\n.*asserted_by/);
    });

    it("throws on an empty stream kind, and on an empty stream id", async () => {
      const noKind = await opened(open);
      await insertRaw(noKind, { ...VALID_ROW, stream_kind: "" });
      const noId = await opened(open);
      await insertRaw(noId, { ...VALID_ROW, stream_id: "" });

      await expect(noKind.transaction((tx) => readStream(tx, { kind: "", id: ALPHA.id }))).rejects.toThrow(
        /event row does not parse/,
      );
      await expect(noId.transaction((tx) => readStream(tx, { kind: ALPHA.kind, id: "" }))).rejects.toThrow(
        /event row does not parse/,
      );
    });
  });

  describe(`${name}: an event the store could not read back unchanged`, () => {
    // JSON.parse makes __proto__ an own key; an object literal would set the prototype instead.
    const withProto: JsonObject = JSON.parse('{"name":"a","__proto__":{"admin":true}}');

    it.each<[string, NewEvent, RegExp]>([
      ["a payload holding NaN", event(ALPHA, "a", { ratio: Number.NaN }), /not plain JSON: .* at \$\.ratio/],
      ["a payload holding an infinity", event(ALPHA, "a", { list: [Number.POSITIVE_INFINITY] }), /at \$\.list\[0\]/],
      ["a payload holding negative zero", event(ALPHA, "a", { n: -0 }), /negative zero at \$\.n/],
      ["a payload with a __proto__ key", event(ALPHA, "a", withProto), /__proto__ at \$\.__proto__/],
      ["an event for another stream id", event(BETA, "a"), /is for stream position\/beta, not position\/alpha/],
      [
        "an event for another stream kind",
        event({ kind: "assignment", id: ALPHA.id }, "a"),
        /is for stream assignment\/alpha, not position\/alpha/,
      ],
      ["an empty type", { ...event(ALPHA, "a"), type: "" }, /event row does not parse/],
      ["a version of zero", { ...event(ALPHA, "a"), v: 0 }, /event row does not parse/],
      ["a version that is not an integer", { ...event(ALPHA, "a"), v: 1.5 }, /event row does not parse/],
      [
        "an asserter with an empty id",
        { ...event(ALPHA, "a"), assertedBy: { kind: "person", id: "" } },
        /event row does not parse/,
      ],
    ])("throws on %s, before writing any event of the batch", async (_name, bad, message) => {
      const storage = await opened(open);

      // The throw is caught inside the transaction, which then commits: nothing
      // was written before it, so nothing depends on the caller rolling back.
      await storage.transaction(async (tx) => {
        const appending = appendEvents(tx, {
          stream: ALPHA,
          expectedVersion: 0,
          recordedAt: RECORDED_AT,
          events: [event(ALPHA, "good"), bad],
        });
        await expect(appending).rejects.toThrow(message);
      });

      expect(await rows(storage, RAW_SQL)).toEqual([]);
    });

    it.each<[string, StreamRef, Partial<NewEvent>]>([
      ["stream kind", { kind: LONE_SURROGATE, id: "alpha" }, {}],
      ["stream id", { kind: "position", id: LONE_SURROGATE }, {}],
      ["type", ALPHA, { type: LONE_SURROGATE }],
      ["position asserting it", ALPHA, { assertedBy: { kind: "position", id: LONE_SURROGATE } }],
      ["person asserting it", ALPHA, { assertedBy: { kind: "person", id: LONE_SURROGATE } }],
      ["provider asserting it", ALPHA, { assertedBy: { kind: "provider", id: LONE_SURROGATE } }],
    ])("throws on a %s that is not well-formed UTF-16, and writes nothing", async (_name, stream, change) => {
      const storage = await opened(open);

      await storage.transaction(async (tx) => {
        const appending = appendEvents(tx, {
          stream,
          expectedVersion: 0,
          recordedAt: RECORDED_AT,
          events: [{ ...event(stream, "a"), ...change }],
        });
        await expect(appending).rejects.toThrow(/not well-formed UTF-16/);
      });

      expect(await rows(storage, RAW_SQL)).toEqual([]);
    });

    it("throws on an empty stream id or kind", async () => {
      const storage = await opened(open);
      const noId: StreamRef = { kind: "position", id: "" };
      const noKind: StreamRef = { kind: "", id: "alpha" };

      await expect(append(storage, noId, 0, [event(noId, "a")])).rejects.toThrow(/event row does not parse/);
      await expect(append(storage, noKind, 0, [event(noKind, "a")])).rejects.toThrow(/event row does not parse/);
      expect(await rows(storage, RAW_SQL)).toEqual([]);
    });
  });
}
