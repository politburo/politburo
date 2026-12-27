import { z } from "zod";
import { load } from "../model/model.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { type Instant, storedInstant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { WorkspaceClosing, type WorkspaceClosingState } from "./workspace-closing.ts";

// The write-side index of whether the workspace is closed: one row while it
// is, none while it is open. A session's call reads it before `handle`, so
// a closed workspace refuses the call without loading any stream (the
// second part of #455). It holds no fact the log does not: it follows the
// workspace's stream, and a rebuild writes it again from that stream.

/** The version of what the index writes. Bump it when that changes, and the next open rebuilds it. */
export const WORKSPACE_CLOSED_VERSION = 1;

/** The index's name in `index_versions`. */
const NAME = "workspace_closed";

const closedRow = z.strictObject({ only: z.literal(1), closed_at: storedInstant });
const versionRow = z.strictObject({ name: z.literal(NAME), version: z.int().min(1), rebuilt_at: storedInstant });

/** When the workspace was closed, or absent while it is open. */
export async function readWorkspaceClosed(tx: StorageTransaction): Promise<{ readonly closedAt: Instant } | undefined> {
  const rows = await tx.query("SELECT only, closed_at FROM workspace_closed", []);
  const [row, ...rest] = rows;
  if (row === undefined) return undefined;
  if (rest.length > 0) throw new Error("The workspace_closed index holds more than one row");
  return { closedAt: closedRow.parse(row).closed_at };
}

/** Writes the index for the workspace's state, as its stream now folds to. */
export async function writeWorkspaceClosed(tx: StorageTransaction, state: WorkspaceClosingState): Promise<void> {
  switch (state.status) {
    case "open":
      await tx.exec("DELETE FROM workspace_closed", []);
      return;
    case "closed": {
      const row = { only: 1, closed_at: state.closedAt };
      // Through the reader's parser first, so no row is written that could not be read.
      closedRow.parse(row);
      await tx.exec(
        `INSERT INTO workspace_closed (only, closed_at) VALUES (?, ?)
ON CONFLICT (only) DO UPDATE SET closed_at = excluded.closed_at`,
        [row.only, row.closed_at],
      );
      return;
    }
    default:
      unreachable(state);
  }
}

/**
 * Brings the index up to date when a workspace is opened: when the version
 * recorded differs from {@link WORKSPACE_CLOSED_VERSION}, or none is
 * recorded, as in a workspace written before step 24, it is written again
 * from the workspace's stream, in one transaction, and its version recorded
 * as rebuilt at `at`.
 */
export async function openWorkspaceClosedIndex(storage: Storage, options: { readonly at: Instant }): Promise<void> {
  await storage.transaction(async (tx) => {
    const [recorded] = await tx.query("SELECT name, version, rebuilt_at FROM index_versions WHERE name = ?", [NAME]);
    if (recorded !== undefined && versionRow.parse(recorded).version === WORKSPACE_CLOSED_VERSION) return;
    const { model } = await load(tx, WorkspaceClosing, WorkspaceClosing.id);
    await writeWorkspaceClosed(tx, model.state);
    const row = { name: NAME, version: WORKSPACE_CLOSED_VERSION, rebuilt_at: options.at };
    versionRow.parse(row);
    await tx.exec(
      `INSERT INTO index_versions (name, version, rebuilt_at) VALUES (?, ?, ?)
ON CONFLICT (name) DO UPDATE SET version = excluded.version, rebuilt_at = excluded.rebuilt_at`,
      [row.name, row.version, row.rebuilt_at],
    );
  });
}
