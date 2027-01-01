import type { PersonalCursor, PersonalInbox, PersonalMail } from "@politburo/core";
import { newest } from "./combined.ts";
import type { Scope } from "./query.ts";

type Key = Pick<PersonalMail, "workspace" | "delivery" | "cursor">;
type Answer = Pick<PersonalInbox, "unread" | "more"> & {
  readonly entries: readonly (Key & Pick<PersonalMail, "topology">)[];
};
type Part = { readonly start?: PersonalCursor; readonly unread: number; readonly truncated: boolean };
export type PageKeys = {
  readonly revision: number;
  readonly complete: boolean;
  readonly shown: number;
  readonly rows: readonly Key[];
  readonly workspaces: ReadonlyMap<string, Part>;
};
type View = PageKeys & {
  readonly gap: boolean;
  readonly warning: boolean;
  readonly refresh: boolean;
  readonly unread: number | undefined;
  readonly empty: boolean;
  readonly older: ReadonlyMap<string, PersonalCursor> | undefined;
};

// These names must come from the reader's validated navigation state.
// A signed page contains neither pending candidates nor their starts.
export function describePage(page: PageKeys, scope?: Scope, knownTimeouts?: ReadonlySet<string>): View {
  const { workspaces, shown, rows, complete } = page;
  const truncated = [...workspaces.values()].some((part) => part.truncated);
  const gap = rows.length < 50 && truncated;
  const warning = gap || !complete;
  const before = new Map<string, PersonalCursor>();
  if (!complete && knownTimeouts && scope) {
    for (const name of knownTimeouts) {
      const start = scope.before.get(name);
      if (start && !workspaces.has(name) && (!scope.workspace || scope.workspace === name)) before.set(name, start);
    }
  }
  const navigable = complete || (!!scope && (scope.before.size === 0 || knownTimeouts !== undefined));
  for (const [name, part] of workspaces) if (part.start) before.set(name, part.start);
  for (const row of rows.slice(0, shown)) before.set(row.workspace, row.cursor);
  return {
    ...page,
    gap,
    warning,
    refresh: warning || shown < Math.min(rows.length, 50),
    unread:
      !complete && workspaces.size === 0
        ? undefined
        : [...workspaces.values()].reduce((sum, part) => sum + part.unread, 0),
    empty: !warning && rows.length === 0,
    older: navigable && shown > 0 && (truncated || rows.length > shown) ? before : undefined,
  };
}

function read(scope: Scope, name: string, answer: Answer): { part: Part; keys: Key[] } {
  const start = scope.before.get(name);
  const seen = new Set<string>();
  const keys: Key[] = [];
  for (const row of answer.entries) {
    if (row.workspace !== name || (scope.topology && row.topology !== scope.topology))
      throw new Error("Crossed workspace answer");
    if (seen.has(row.delivery)) continue;
    seen.add(row.delivery);
    keys.push({
      workspace: name,
      delivery: row.delivery,
      cursor: { scope: row.cursor.scope, at: row.cursor.at, sequence: row.cursor.sequence },
    });
  }
  return { part: { ...(start ? { start: { ...start } } : {}), unread: answer.unread, truncated: answer.more }, keys };
}

// Unseen rows may come immediately after the last key of any partial
// source. No key older than the earliest such cut is proven.
class Prefix {
  #cut: Key | null | undefined;
  add(keys: readonly Key[]): void {
    if (this.#cut === null) return;
    const last = keys.at(-1);
    if (!last) this.#cut = null;
    else if (!this.#cut || newest(last, this.#cut) < 0) this.#cut = last;
  }
  keep(parts: Map<string, Part>, keys: Key[], available: (row: Key) => boolean) {
    const rows: Key[] = [];
    let shown = 0;
    for (const row of keys.sort(newest)) {
      if (this.#cut !== null && (!this.#cut || newest(row, this.#cut) <= 0) && rows.length < shown + 50) {
        if (shown === rows.length && shown < 50 && available(row)) shown++;
        rows.push(row);
      } else {
        const part = parts.get(row.workspace);
        if (part) parts.set(row.workspace, { ...part, truncated: true });
      }
    }
    return { rows, shown };
  }
}

/** Only successful workspace reads supply names. Discovery gaps survive as a bit. */
export function collectPage(
  scope: Scope,
  answers: ReadonlyMap<string, Answer>,
  complete: boolean,
  knownTimeouts?: ReadonlySet<string>,
): View {
  const prefix = new Prefix();
  const parts = new Map<string, Part>();
  const keys: Key[] = [];
  for (const [name, answer] of answers) {
    if (scope.workspace && scope.workspace !== name) continue;
    const { part, keys: entries } = read(scope, name, answer);
    parts.set(name, part);
    if (answer.more) prefix.add(entries);
    keys.push(...entries);
  }
  return describePage(
    { revision: 0, complete, workspaces: parts, ...prefix.keep(parts, keys, () => true) },
    scope,
    knownTimeouts,
  );
}

/** Replace exactly one checked contribution. Omitted keys may follow the
 * previous last key, even if that key's own workspace was just refused. */
export function replacePage(
  previous: PageKeys,
  name: string,
  answer: Answer | undefined,
  scope: Scope,
  knownTimeouts?: ReadonlySet<string>,
): View {
  if (!previous.workspaces.has(name)) throw new Error("Changed scope needs a fresh page");
  if (scope.workspace && scope.workspace !== name) throw new Error("Changed scope needs a fresh page");
  const parts = new Map(previous.workspaces);
  parts.delete(name);
  const omitted = [...parts.values()].some((part) => part.truncated);
  const prefix = new Prefix();
  if (omitted) prefix.add(previous.rows);
  const keys = previous.rows.filter((row) => row.workspace !== name);
  const displayed = new Set(previous.rows.slice(0, previous.shown));
  if (answer) {
    const { part, keys: entries } = read(scope, name, answer);
    parts.set(name, part);
    if (answer.more) prefix.add(entries);
    keys.push(...entries);
  }
  const kept = prefix.keep(parts, keys, (row) => row.workspace === name || displayed.has(row));
  const timeouts = knownTimeouts && new Set(knownTimeouts);
  timeouts?.delete(name);
  return describePage(
    { revision: previous.revision + 1, workspaces: parts, complete: previous.complete, ...kept },
    scope,
    timeouts,
  );
}

type RequestKey = { readonly workspace: string; readonly revision: number };
/** One per tab. A late response must match the current request by identity,
 * even if a cancelled request was retried from the same signed revision. */
export class Refreshes {
  #revision: number;
  #pending = new Set<string>();
  #active: RequestKey | undefined;
  constructor(revision: number) {
    this.#revision = revision;
  }
  hint(workspace: string): void {
    this.#pending.add(workspace);
  }
  next(): RequestKey | undefined {
    if (this.#active) return undefined;
    const next = this.#pending.values().next();
    if (next.done) return undefined;
    this.#pending.delete(next.value);
    this.#active = { workspace: next.value, revision: this.#revision };
    return this.#active;
  }
  cancel(key: RequestKey): void {
    if (key === this.#active) this.#active = undefined;
  }
  accept(key: RequestKey, revision: number): boolean {
    if (key !== this.#active || revision !== this.#revision + 1 || !Number.isSafeInteger(revision)) return false;
    this.#revision = revision;
    this.#active = undefined;
    return true;
  }
}
