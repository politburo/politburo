import { load } from "../model/model.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { storedTopologyName } from "../topology-document/topology-document.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { RoleBindings } from "./role-bindings.ts";

/**
 * Whether `person` holds a role in any topology of this workspace (#420 part
 * 3c). It reads each topology's role bindings through `load`, as a decision
 * does, and reads no query model. A topology with no bindings stream holds
 * no one, so a workspace never applied to answers no.
 */
export async function holdsARoleHere(tx: StorageTransaction, person: string): Promise<boolean> {
  return (await admissionTopology(tx, person)) !== undefined;
}

/** Give the browser one current role for mailbox actions, independently of the mail's stamp. */
export async function admissionTopology(tx: StorageTransaction, person: string): Promise<TopologyName | undefined> {
  const rows = await tx.query("SELECT DISTINCT stream_id FROM events WHERE stream_kind = ?", [RoleBindings.streamKind]);
  for (const row of rows) {
    const topology = row.stream_id;
    if (typeof topology !== "string") throw new Error("A role bindings stream has an id that is not text");
    const { model } = await load(tx, RoleBindings, topology);
    if (model.rolesOf(person).length > 0) return storedTopologyName.parse(topology);
  }
  return undefined;
}
