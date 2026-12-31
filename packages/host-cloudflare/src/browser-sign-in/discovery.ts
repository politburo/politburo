/** Only a fresh yes grants admission. The directory keeps the queue private. */
export type Progress = {
  readonly admitted: readonly string[];
  readonly unconfirmed: readonly string[];
  readonly pending: readonly string[];
};

type Check = (name: string) => Promise<boolean>;

async function bounded(read: Promise<boolean>, milliseconds: number): Promise<boolean | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), milliseconds);
    });
    return await Promise.race([read, timeout]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const READ_MS = 2000;
const PAGE_MS = 5000;

export async function discover(previous: Progress, check: Check): Promise<Progress> {
  const end = Date.now() + PAGE_MS;
  // Unstarted names get the first turn on Retry. Put every name we try
  // behind them, even a previously admitted one that needs a fresh check.
  const names = [...previous.pending, ...previous.admitted];
  const known = new Set([...previous.admitted, ...previous.unconfirmed]);
  const admitted: string[] = [];
  const failed: string[] = [];
  let cursor = 0;
  async function next(): Promise<void> {
    while (cursor < names.length && end - Date.now() >= READ_MS) {
      const name = names[cursor++];
      if (name === undefined) return;
      const read = check(name);
      const answer = await bounded(read, READ_MS);
      if (answer === undefined) {
        failed.push(name);
        // Ignore late results, but keep the slot until the RPC settles
        // or this page ends. A timeout alone cannot cancel an RPC.
        const remaining = end - Date.now();
        if (remaining > 0) await bounded(read, remaining);
      } else if (answer) admitted.push(name);
    }
  }
  await Promise.all(Array.from({ length: 4 }, next));
  const pending = [...names.slice(cursor), ...failed];
  return { admitted: admitted.sort(), pending, unconfirmed: pending.filter((name) => known.has(name)).sort() };
}
