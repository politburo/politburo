/** A hint only determines the order of checks. Never return a name without a fresh yes. */
export type Progress = {
  readonly admitted: readonly string[];
  readonly untried: readonly string[];
  readonly failed: readonly string[];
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

export async function discover(previous: Progress, check: Check): Promise<Progress> {
  const end = Date.now() + 5000;
  const names = [...previous.admitted, ...previous.untried, ...previous.failed];
  const admitted: string[] = [];
  const failed: string[] = [];
  let cursor = 0;
  async function next(): Promise<void> {
    while (cursor < names.length) {
      const remaining = end - Date.now();
      if (remaining <= 0) return;
      const name = names[cursor++];
      if (name === undefined) return;
      const answer = await bounded(check(name), Math.min(2000, remaining));
      if (answer === undefined) failed.push(name);
      else if (answer) admitted.push(name);
    }
  }
  await Promise.all(Array.from({ length: 4 }, next));
  return { admitted: admitted.sort(), untried: names.slice(cursor), failed };
}
