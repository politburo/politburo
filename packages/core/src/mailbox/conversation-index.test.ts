import { expect, it } from "vitest";
import { readEventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { messageWorld } from "../../test-support/message/message-world.ts";
import { olderMigrations } from "../../test-support/older-migrations.ts";
import { GIVEN_AT } from "../../test-support/topology/topology-world.ts";
import { parseEventRow } from "../event-store/event-row.ts";
import { Message } from "../message/message.ts";
import { parseEvent } from "../model/model.ts";
import { PERSON_SENDS } from "./conversation.ts";

it("retries the whole step and seeks each released person send through the index", async () => {
  const world = messageWorld();
  try {
    // The historical fixtures have position senders. Exercise the common
    // single-position form with a person stamp under each released reader.
    const source = readEventFixture("MessageStored", 4, "person-writer");
    const { sentWith: _method, ...fields } = source.payload;
    const to = { kind: "position", position: "position-2" };
    const versions = [1, 2, 3, 4];
    const events = versions.map((v) => ({
      ...source,
      v,
      stream: { kind: "message", id: `version-${v}` },
      payload: { ...fields, to, deliveries: [{ delivery: `copy-${v}`, recipient: to }] },
    }));
    for (const event of events) expect(parseEvent(Message, event).v).toBe(versions.at(-1));
    await world.given(...events);
    await world.unopened(async (core, host) => {
      const storage = host.storage;
      await storage.transaction(async (tx) => {
        await tx.exec("DROP INDEX person_sent", []);
        await olderMigrations(tx, 33);
        await tx.exec(
          "CREATE TRIGGER interrupt_ledger BEFORE INSERT ON schema_migrations WHEN NEW.step=33 BEGIN SELECT RAISE(ABORT,'ledger failed'); END",
          [],
        );
      });
      await expect(core.openWorkspace(storage, { at: GIVEN_AT })).rejects.toThrow("ledger failed");
      await storage.transaction(async (tx) => {
        expect(await tx.query("SELECT name FROM sqlite_schema WHERE name='person_sent'", [])).toEqual([]);
        expect(await tx.query("SELECT step FROM schema_migrations WHERE step>=33", [])).toEqual([]);
        await tx.exec("DROP TRIGGER interrupt_ledger", []);
      });
    });
    const params = ["person-1", Number.MAX_SAFE_INTEGER, 100];
    const plan = await world.query(`EXPLAIN QUERY PLAN ${PERSON_SENDS}`, params);
    expect(plan).toMatchObject([
      { detail: expect.stringMatching(/SEARCH events USING (COVERING )?INDEX person_sent/) },
    ]);
    const rows = await world.query(PERSON_SENDS, params);
    expect(rows.map((row) => parseEventRow(row).v)).toEqual([4, 3, 2, 1]);
    expect(await world.query(PERSON_SENDS, ["someone-else", 100, 100])).toEqual([]);
  } finally {
    world.dispose();
  }
});
