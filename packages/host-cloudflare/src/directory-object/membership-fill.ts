import type { StorageTransaction } from "@politburo/core";

// One page and one wave of probes per alarm. Each wave advances past
// failures, including calls that are still outstanding at the deadline.
const PAGE = 4;
export const RETRY_MS = 60_000;
export const NEXT_MS = 1_000;

export async function needsFill(tx: StorageTransaction): Promise<boolean> {
  const [row] = await tx.query("SELECT scanned FROM inbox_fill WHERE singleton=1", []);
  if (row?.scanned !== 1) return true;
  return (await tx.query("SELECT 1 FROM inbox_report WHERE state='pending' LIMIT 1", [])).length !== 0;
}

export async function notePending(tx: StorageTransaction, name: string): Promise<void> {
  await tx.exec(
    "INSERT INTO inbox_report(workspace,state) SELECT ?1,'pending' WHERE NOT EXISTS (SELECT 1 FROM inbox_report WHERE workspace=?1)",
    [name],
  );
}

function text(value: unknown) {
  if (typeof value !== "string") throw new Error("Invalid membership fill name");
  return value;
}

/** Commit both cursors and all pending names before crossing an object boundary. */
export async function takeBatch(tx: StorageTransaction): Promise<{ names: string[]; next: boolean }> {
  const [row] = await tx.query("SELECT after_name,retry_after,scanned FROM inbox_fill WHERE singleton=1", []);
  let after = row?.after_name ?? null;
  let scanned = row?.scanned === 1;
  if (!scanned) {
    const names = await tx.query("SELECT name FROM workspaces WHERE name>? ORDER BY name LIMIT ?", [after ?? "", PAGE]);
    for (const { name } of names) {
      after = text(name);
      await notePending(tx, after);
    }
    scanned = names.length < PAGE;
  }
  const pending = await tx.query(
    "SELECT workspace FROM inbox_report WHERE state='pending' AND workspace>? ORDER BY workspace LIMIT ?",
    [row?.retry_after ?? "", PAGE],
  );
  const names = pending.map((r) => text(r.workspace));
  const last = names.at(-1);
  // A full page may end exactly at the last pending name. Look ahead by
  // one indexed seek to avoid a fast loop on four unanswered reports.
  const more =
    last !== undefined &&
    (await tx.query("SELECT 1 FROM inbox_report WHERE state='pending' AND workspace>? LIMIT 1", [last])).length > 0;
  const next = more || !scanned;
  await tx.exec(
    `INSERT INTO inbox_fill(singleton,after_name,retry_after,scanned) VALUES(1,?,?,?)
 ON CONFLICT(singleton) DO UPDATE SET after_name=excluded.after_name,retry_after=excluded.retry_after,scanned=excluded.scanned`,
    [after, next ? (last ?? row?.retry_after ?? null) : null, scanned ? 1 : 0],
  );
  return { names, next };
}

export async function probeBatch(
  names: readonly string[],
  probe: (name: string) => Promise<"pending" | "absent">,
): Promise<string[]> {
  const absent: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 2000);
    });
    await Promise.race([
      timeout,
      Promise.all(
        names.map(async (name) => {
          try {
            if ((await probe(name)) === "absent") absent.push(name);
          } catch {
            // Only a confirmed absence can settle without a report.
          }
        }),
      ),
    ]);
    return absent.slice();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
