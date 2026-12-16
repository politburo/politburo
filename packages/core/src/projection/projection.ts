import { z } from "zod";
import type { StoredEvent } from "../event/event.ts";
import { readLog } from "../event-store/event-store.ts";
import { type EventBody, type ModelClass, parseEvent } from "../model/model.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { type Instant, instant } from "../time/time.ts";

/**
 * A query model's projector: it keeps tables of its own up to date from the
 * events of one kind of stream, for reads that no decision makes.
 *
 * - **One kind of stream.** It reads the events of its source model, through
 *   that model's schema, and no other. A view over two kinds joins two query
 *   models' tables at read time.
 * - **Only the event and its own tables.** `project` never reads another
 *   projector's tables, loads a model or reads the log, so the order in which
 *   projectors are rebuilt never matters.
 * - **In the transaction that appends.** `handle` passes each projector every
 *   event of its kind that a command appends, the decision's and its
 *   policies' alike, in log order, before the command's outcome is stored. A
 *   throw rolls the whole command back.
 * - **Rebuilt whole when its version changes.** The version is recorded in
 *   storage. When a workspace is opened, a projector whose recorded version
 *   differs from its own, or that has none recorded, has its tables emptied
 *   and every event of its kind in the log projected again, in one
 *   transaction. Bump the version whenever what `project` writes for an event
 *   already in the log would change.
 *
 * Its tables are created by schema steps, like every other table. An event
 * appended without `handle`, as a test's given events are, reaches no
 * projector until the projector is next rebuilt.
 */
export interface Projector<Body extends EventBody = EventBody> {
  /** Its key in storage, where its version is recorded. Never changed once released. */
  readonly name: string;
  /** A positive integer. A change rebuilds this projector alone, the next time the workspace is opened. */
  readonly version: number;
  /** The model whose stream kind it reads, and whose schema reads each event. */
  readonly source: ModelClass<unknown, Body>;
  /** The tables it owns, all emptied before a rebuild. No other projector writes them. */
  readonly tables: readonly string[];
  /** Applies one event of its stream kind to its tables. Called in log order. */
  project(tx: StorageTransaction, event: StoredEvent & Body): Promise<void>;
}

/** How many events of the log a rebuild reads at a time. Only memory depends on it, not the result. */
const REBUILD_PAGE = 500;

/**
 * Passes each event to every projector of its stream kind, in the order
 * given, inside the caller's transaction. Events of a kind no projector
 * reads are passed to none.
 */
export async function projectEvents(
  tx: StorageTransaction,
  projection: { readonly projectors: readonly Projector[]; readonly events: readonly StoredEvent[] },
): Promise<void> {
  // One after another: calls on one storage transaction are never made together.
  for (const event of projection.events) {
    for (const projector of projection.projectors) {
      if (event.stream.kind === projector.source.streamKind) {
        await projector.project(tx, parseEvent(projector.source, event));
      }
    }
  }
}

/**
 * Empties a projector's tables and projects every event of its kind in the
 * log again, inside the caller's transaction, then records its version as
 * rebuilt at `at`. What the tables held before plays no part in the result.
 */
export async function rebuildProjector(
  tx: StorageTransaction,
  rebuild: { readonly projector: Projector; readonly at: Instant },
): Promise<void> {
  const { projector, at } = rebuild;
  for (const table of projector.tables) await tx.exec(`DELETE FROM ${quoted(table)}`, []);
  for (let after = 0; ; ) {
    const page = await readLog(tx, { after, limit: REBUILD_PAGE });
    const last = page.at(-1);
    if (last === undefined) break;
    await projectEvents(tx, { projectors: [projector], events: page });
    after = last.sequence;
  }
  const row = { projector: projector.name, version: projector.version, rebuilt_at: at };
  // Through the reader's parser first, so no row is written that could not be read.
  versionRow.parse(row);
  await tx.exec(
    `INSERT INTO projector_versions (projector, version, rebuilt_at) VALUES (?, ?, ?)
ON CONFLICT (projector) DO UPDATE SET version = excluded.version, rebuilt_at = excluded.rebuilt_at`,
    [row.projector, row.version, row.rebuilt_at],
  );
}

/**
 * Brings each projector given up to date when a workspace is opened: one
 * whose version recorded in storage differs from its own, or that has none
 * recorded, is rebuilt, each in a transaction of its own. The others are left
 * alone. The schema must already be up to date: see `openEventStore`.
 *
 * The version recorded for a projector not given is forgotten first, since
 * nothing keeps its tables up to date while the code does not hold it: if it
 * comes back, it is rebuilt whatever its version.
 *
 * Throws when a projector's version is not a positive integer, when two share
 * a name, and on a recorded version that does not parse.
 */
export async function openProjections(
  storage: Storage,
  options: { readonly projectors: readonly Projector[]; readonly at: Instant },
): Promise<void> {
  const { projectors, at } = options;
  const names = namesOf(projectors);
  await storage.transaction(async (tx) => {
    for (const { projector } of await tx.query("SELECT projector FROM projector_versions", [])) {
      if (typeof projector !== "string") throw new Error("A projector version without a name");
      if (!names.has(projector)) await tx.exec("DELETE FROM projector_versions WHERE projector = ?", [projector]);
    }
  });
  for (const projector of projectors) {
    await storage.transaction(async (tx) => {
      if ((await recordedVersion(tx, projector.name)) !== projector.version) {
        await rebuildProjector(tx, { projector, at });
      }
    });
  }
}

/** The projectors' names. Throws on a version that is not a positive integer, and on a name given twice. */
function namesOf(projectors: readonly Projector[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const { name, version } of projectors) {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new RangeError(`Projector ${name} has version ${version}, not a positive integer`);
    }
    if (names.has(name)) throw new Error(`Two projectors are named ${name}`);
    names.add(name);
  }
  return names;
}

const versionRow = z.object({
  projector: z.string().min(1),
  version: z.int().min(1),
  rebuilt_at: z.number().refine((milliseconds) => instant(milliseconds).ok, "not an instant"),
});

/** The version recorded for a projector, or nothing when it was never built. */
async function recordedVersion(tx: StorageTransaction, projector: string): Promise<number | undefined> {
  const [row] = await tx.query("SELECT projector, version, rebuilt_at FROM projector_versions WHERE projector = ?", [
    projector,
  ]);
  if (row === undefined) return undefined;
  const parsed = versionRow.safeParse(row);
  if (!parsed.success) {
    throw new Error(`The version of projector ${projector} does not parse:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data.version;
}

// A table's name is an identifier, which SQL cannot take as a parameter. The
// names come from the projectors' code, never from a request.
function quoted(table: string): string {
  return `"${table.replaceAll('"', '""')}"`;
}
