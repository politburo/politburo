import { z } from "zod";
import type { StoredEvent } from "../event/event.ts";
import { readLog } from "../event-store/event-store.ts";
import type { IndexReader } from "../handler/handler.ts";
import { parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { recordName } from "../position-name/position-name.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import type { PositionIdEntry } from "../topology/topology.ts";
import { storedPositionKey } from "../topology-document/topology-document.ts";
import type { GroupKey, TopologyName } from "../topology-document/topology-names.ts";

/** A join counts open positions in its own transaction, before appending anything. */
export async function groupCount(tx: IndexReader, topology: TopologyName, group: GroupKey): Promise<number> {
  const [row] = await tx.query("SELECT COUNT(*) AS n FROM group_positions WHERE topology = ? AND group_key = ?", [
    topology,
    group,
  ]);
  return z.int().min(0).parse(row?.n);
}

/** A group send declares only this entry's open streams, in position id order. */
export async function openGroupIds(
  tx: IndexReader,
  topology: TopologyName,
  group: GroupKey,
): Promise<readonly PositionId[]> {
  const rows = await tx.query(
    "SELECT position_id FROM group_positions WHERE topology = ? AND group_key = ? ORDER BY position_id",
    [topology, group],
  );
  return rows.map((row) => readPositionId(row.position_id));
}

function readPositionId(value: unknown): PositionId {
  const id = positionId(z.string().parse(value));
  if (!id.ok) throw new Error("Invalid id in group_positions");
  return id.value;
}

/** The v7 event requires all group keys together in binary order. */
export async function openPositions(tx: IndexReader, topology: TopologyName): Promise<readonly PositionIdEntry[]> {
  const rows = await tx.query(
    "SELECT position_key, position_id FROM group_positions WHERE topology = ? ORDER BY position_key",
    [topology],
  );
  return rows.map((row) => {
    return { key: storedPositionKey.parse(row.position_key), id: readPositionId(row.position_id) };
  });
}

/** Names stay taken after retirement. Only positions still open count toward the ceiling. */
export async function indexGroupPositions(tx: StorageTransaction, events: readonly StoredEvent[]): Promise<void> {
  for (const event of events) {
    if (event.stream.kind !== Position.streamKind) continue;
    if (event.type === "PositionCreated") {
      const created = parseEvent(Position, event);
      if (created.type !== "PositionCreated") throw new Error("Expected a position creation");
      const { origin, topology, key } = created.payload;
      if (origin.kind !== "join") continue;
      await recordName(tx, origin.name);
      await tx.exec(
        "INSERT INTO group_positions (topology, group_key, position_key, position_id) VALUES (?, ?, ?, ?)",
        [topology, origin.group, key, event.stream.id],
      );
    } else if (event.type === "PositionRetired" || event.type === "PositionDrainApplied") {
      await tx.exec("DELETE FROM group_positions WHERE position_id = ?", [event.stream.id]);
    }
  }
}

// Rebuild the two indexes as a pair. Each has the same source and cursor.
const VERSION = 1;
export async function openGroupPositions(storage: Storage, { at }: { readonly at: Instant }): Promise<void> {
  await storage.transaction(async (tx) => {
    // One version for the pair saves a second seek and row on every workspace open.
    const [recorded] = await tx.query("SELECT version FROM index_versions WHERE name = ?", ["group_positions"]);
    if (recorded?.version === VERSION) return;
    await tx.exec("DELETE FROM group_positions", []);
    await tx.exec("DELETE FROM position_names", []);
    for (let after = 0; ; ) {
      const page = await readLog(tx, { after, limit: 50 });
      const last = page.at(-1);
      if (!last) break;
      await indexGroupPositions(tx, page);
      after = last.sequence;
    }
    await tx.exec(
      `INSERT INTO index_versions (name,version,rebuilt_at) VALUES (?,?,?)
ON CONFLICT (name) DO UPDATE SET version=excluded.version, rebuilt_at=excluded.rebuilt_at`,
      ["group_positions", VERSION, at],
    );
  });
}
