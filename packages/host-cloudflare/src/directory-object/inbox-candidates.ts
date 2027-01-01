import type { StorageTransaction } from "@politburo/core";
import { needsFill } from "./membership-fill.ts";

/** Both the coverage decision and its names belong to one directory snapshot. */
export async function inboxCandidates(
  tx: StorageTransaction,
  person: string,
): Promise<{ readonly settled: boolean; readonly names: readonly string[] }> {
  const settled = !(await needsFill(tx));
  const rows = settled
    ? await tx.query("SELECT workspace AS name FROM inbox_membership WHERE person=? ORDER BY workspace", [person])
    : await tx.query("SELECT name FROM workspaces ORDER BY name", []);
  return {
    settled,
    names: rows.map(({ name }) => {
      if (typeof name !== "string") throw new Error("Invalid directory workspace");
      return name;
    }),
  };
}
