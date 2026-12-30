import { afterEach, beforeEach, expect, it } from "vitest";
import { readEventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { createHarness, type Harness } from "../../test-support/harness.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import type { IndexReader } from "../handler/handler.ts";
import { parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { instant } from "../time/time.ts";
import { positionName } from "../topology-document/topology-names.ts";
import { animals, firstWords } from "./words.ts";

let harness: Harness;
beforeEach(async () => {
  harness = createHarness();
  await harness.call(
    () => import("../event-store/event-store.ts"),
    (store, host) => store.openEventStore(host.storage, { at: made(instant(1)) }),
  );
});
afterEach(() => harness.dispose());

const names = () => import("./position-name.ts");

it("makes 65,536 distinct pairs of plain words that fit a position name", () => {
  for (const words of [firstWords, animals]) {
    expect(words).toHaveLength(256);
    expect(new Set(words).size).toBe(256);
    for (const word of words) expect(word).toMatch(/^[a-z]+$/);
  }
  for (const first of firstWords) {
    for (const animal of animals) {
      if (!positionName(`${first}-${animal}`).ok) throw new Error(`Invalid pair: ${first}-${animal}`);
    }
  }
});

it("takes a fresh id on a clash, across calls and regardless of group", async () => {
  const first = await harness.call(names, ({ drawName, recordName }, host) =>
    host.storage.transaction(async (tx) => {
      const name = await drawName(tx, { newId: () => "Aa" });
      if (name === undefined) throw new Error("An empty workspace has every name free");
      await recordName(tx, name);
      return name;
    }),
  );
  await harness.call(names, async ({ drawName, recordName }, host) => {
    let draws = 0;
    await host.storage.transaction(async (tx) => {
      // Different ids with the same word pair: 31 * 65 + 97 equals 31 * 66 + 66.
      const second = await drawName(tx, { newId: () => (++draws === 1 ? "BB" : "draw-2") });
      expect(draws).toBe(2);
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      expect(second).toBe(await drawName(tx, { newId: () => "draw-2" }));
    });
    await expect(host.storage.transaction((tx) => recordName(tx, first))).rejects.toThrow(/UNIQUE/);
  });
});

// The last draw, "ba9b", picks (255, 200). Exercise both wraps and
// keep a case that needs the very last animal of the very last first word.
it.each([
  [255, 255],
  [255, 5],
  [0, 5],
  [7, 250],
] as const)("finds the sole free pair (%i, %i), then reports exhaustion", async (first, second) => {
  await harness.call(names, ({ drawName, recordName }, host) =>
    host.storage.transaction(async (tx) => {
      const last = made(positionName(`${firstWords[first]}-${animals[second]}`));
      await tx.exec(
        `INSERT INTO position_names (name)
         SELECT a.value || '-' || b.value FROM json_each(?) a CROSS JOIN json_each(?) b
         WHERE a.value || '-' || b.value <> ?`,
        [JSON.stringify(firstWords), JSON.stringify(animals), last],
      );
      // A name from a previous list must not make a count look full.
      await recordName(tx, made(positionName("zucchini-oldword")));
      let draws = 0;
      const ids = {
        newId: () => {
          if (++draws > 8) throw new Error("Expected the search after eight draws");
          return draws === 8 ? "ba9b" : `draw-${draws}`;
        },
      };
      expect(await drawName(tx, ids)).toBe(last);
      expect(draws).toBe(8);
      await recordName(tx, last);
      draws = 0;
      let reads = 0;
      const reader: IndexReader = {
        query(sql, params) {
          reads++;
          return tx.query(sql, params);
        },
      };
      expect(await drawName(reader, ids)).toBeUndefined();
      expect(reads).toBe(8 + 256);
      expect(draws).toBe(8);
    }),
  );
});

it("uses the eighth id when free and searches from that pair on the next clash", async () => {
  await harness.call(names, ({ drawName, recordName }, host) =>
    host.storage.transaction(async (tx) => {
      // One ASCII character picks the first word and the animal at its character code.
      for (let i = 0; i < 7; i++) {
        await recordName(tx, made(positionName(`${firstWords[0]}-${animals[97 + i]}`)));
      }
      let draws = 0;
      const ids = { newId: () => String.fromCharCode(97 + draws++) };
      const eighth = made(positionName(`${firstWords[0]}-${animals[104]}`));
      expect(await drawName(tx, ids)).toBe(eighth);
      expect(draws).toBe(8);
      await recordName(tx, eighth);
      draws = 0;
      expect(await drawName(tx, ids)).toBe(`${firstWords[0]}-${animals[105]}`);
      expect(draws).toBe(8);
    }),
  );
});

it("reopens a join by its stored text even when neither word is in the lists", () => {
  const event = readEventFixture("PositionCreated", 2);
  const name = "cedar-fox";
  expect(firstWords).not.toContain("cedar");
  expect(animals).not.toContain("fox");
  const group = "payments/api/builders";
  const origin = { kind: "join", group, name, credential: { kind: "role_invite", id: "invite-1" } };
  const reopened = parseEvent(Position, {
    ...event,
    payload: { ...event.payload, key: `${group}.${name}`, origin },
  });
  expect(reopened.payload).toMatchObject({ origin, key: `${group}.${name}` });
});
