import { load, RoleBindings, type StorageTransaction, topologyName } from "@politburo/core";
import { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";
import { type WorkspaceId, workspaceId } from "../workspace-id/workspace-id.ts";

/** A complete discovery hint for one workspace. It grants no access. */
export type MembershipReport = {
  readonly workspace: WorkspaceId;
  /** Greatest workspace log sequence of a role event, zero before the first. */
  readonly revision: number;
  /** Distinct immutable person ids in ascending order, including an empty list. */
  readonly people: readonly string[];
};

/**
 * The name and storage come from the same object. Without a name or event
 * store there is no report to send. Never open or migrate a store here.
 * The revision and every binding fold share a single read transaction.
 */
export async function membershipReport(state: DurableObjectState): Promise<MembershipReport | undefined> {
  const workspace = workspaceId(state.id.name ?? "");
  if (!workspace.ok) return undefined;
  return new DurableObjectStorageAdapter(state.storage).transaction(async (tx) => {
    const columns = await tx.query("SELECT 1 FROM pragma_table_info('events') LIMIT 1", []);
    if (!columns.length) return undefined;
    return readMembership(tx, workspace.value);
  });
}

/** Read in the same transaction as the producer's due mark and trusted identity. */
export async function readMembership(tx: StorageTransaction, workspace: WorkspaceId): Promise<MembershipReport> {
  const streams = await tx.query(
    "SELECT stream_id, MAX(sequence) AS revision FROM events WHERE stream_kind = ? GROUP BY stream_id",
    [RoleBindings.streamKind],
  );
  const people = new Set<string>();
  let revision = 0;
  for (const row of streams) {
    const name = topologyName(typeof row.stream_id === "string" ? row.stream_id : "");
    if (!name.ok || typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 1)
      throw new Error("Invalid role bindings stream or sequence");
    revision = Math.max(revision, row.revision);
    const { model } = await load(tx, RoleBindings, name.value);
    if (model.state.status === "bound") {
      for (const binding of model.state.bindings) people.add(binding.person);
    }
  }
  return { workspace, revision, people: [...people].sort() };
}
