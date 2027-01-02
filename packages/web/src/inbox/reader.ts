import type { PersonalInbox } from "@politburo/core";
import { Inbox } from "./combined.ts";
import type { Scope } from "./query.ts";

export type InboxProgress = {
  readonly admitted: readonly string[];
  readonly pending: readonly string[];
  readonly unconfirmed: readonly string[];
};
type Reader = {
  readonly scope: Scope;
  readonly settled: boolean;
  readonly retry: boolean;
  readonly selected?: string;
  readonly read: (name: string) => Promise<PersonalInbox | undefined>;
};

const PAGE_MS = 5000;
const READ_MS = 2000;
const timeout = Symbol("timeout");
async function within<T>(job: Promise<T>, ms: number): Promise<T | typeof timeout> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      job,
      new Promise<typeof timeout>((resolve) => {
        timer = setTimeout(() => resolve(timeout), ms);
      }),
    ]);
  } catch {
    return timeout;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Scheduling data stays on the host. Only this request's answers can supply mail. */
export async function readInbox(
  previous: InboxProgress,
  reader: Reader,
): Promise<{ readonly inbox: Inbox; readonly progress: InboxProgress }> {
  const names = [...previous.pending, ...previous.admitted];
  // A detail GET must not spend all four slots on unrelated pending reads.
  // Move only an existing candidate. Its admission still comes from this read.
  const selected = reader.selected;
  const selectedIndex = selected ? names.indexOf(selected) : -1;
  if (selected && selectedIndex > 0) {
    names.splice(selectedIndex, 1);
    names.unshift(selected);
  }
  const known = new Set([...previous.admitted, ...previous.unconfirmed]);
  const answers = new Map<string, PersonalInbox | undefined>();
  const unstarted: string[] = [],
    failed: string[] = [];
  const slots = new Set<Promise<PersonalInbox | undefined>>();
  async function round(queue: readonly string[]): Promise<void> {
    const end = Date.now() + PAGE_MS;
    let index = 0;
    async function worker(): Promise<void> {
      while (index < queue.length && end - Date.now() >= READ_MS) {
        if (slots.size >= 4) {
          if (
            (await within(Promise.race([...slots].map((p) => p.catch(() => undefined))), end - Date.now())) === timeout
          )
            return;
          continue;
        }
        const name = queue[index++];
        if (name === undefined) return;
        const job = reader.read(name);
        slots.add(job);
        const release = () => slots.delete(job);
        void job.then(release, release);
        const answer = await within(job, READ_MS);
        if (answer === timeout) failed.push(name);
        else answers.set(name, answer);
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    unstarted.push(...queue.slice(index));
  }
  if (reader.retry && selectedIndex < 0) {
    await round(previous.admitted);
    await round(previous.pending);
  } else await round(names);
  const pending = [...unstarted, ...failed];
  const admitted = Array.from(answers)
    .filter(([, answer]) => answer !== undefined)
    .map(([name]) => name)
    .sort();
  return {
    inbox: new Inbox(
      {
        scope: reader.scope,
        settled: reader.settled,
        candidates: new Map(
          names.map((name) => [name, reader.settled ? "hint" : known.has(name) ? "previous" : "unchecked"]),
        ),
      },
      answers,
    ),
    progress: { pending, admitted, unconfirmed: pending.filter((name) => known.has(name)).sort() },
  };
}
