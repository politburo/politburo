import { load } from "../model/model.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { RoleBindings } from "./role-bindings.ts";

/**
 * Whether `person` holds a role in any topology of this workspace (#420 part
 * 3c). It reads each topology's role bindings through `load`, as a decision
 * does, and reads no query model. A topology with no bindings stream holds
 * no one, so a workspace never applied to answers no.
 */
export async function holdsARoleHere(tx: StorageTransaction, person: string): Promise<boolean> {
  const rows = await tx.query("SELECT DISTINCT stream_id FROM events WHERE stream_kind = ?", [RoleBindings.streamKind]);
  for (const row of rows) {
    const topology = row.stream_id;
    if (typeof topology !== "string") throw new Error("A role bindings stream has an id that is not text");
    const { model } = await load(tx, RoleBindings, topology);
    if (model.rolesOf(person).length > 0) return true;
  }
  return false;
}
