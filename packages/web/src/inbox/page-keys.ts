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

export function describePage(page: PageKeys): View {
  const { workspaces, shown, rows, complete } = page;
  const truncated = [...workspaces.values()].some((part) => part.truncated);
  const gap = rows.length < 50 && truncated;
  const warning = gap || !complete;
  const before = new Map<string, PersonalCursor>();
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
    older: shown > 0 && (truncated || rows.length > shown) ? before : undefined,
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

function limit(parts: Map<string, Part>, rows: Key[], keep: (row: Key) => boolean): Key[] {
  const kept: Key[] = [];
  for (const row of rows.sort(newest)) {
    if (kept.length < 100 && keep(row)) kept.push(row);
    else {
      const part = parts.get(row.workspace);
      if (part) parts.set(row.workspace, { ...part, truncated: true });
    }
  }
  return kept;
}

/** Only successful workspace reads supply names. Discovery gaps survive as a bit. */
export function collectPage(scope: Scope, answers: ReadonlyMap<string, Answer>, complete: boolean): View {
  const parts = new Map<string, Part>();
  const keys: Key[] = [];
  for (const [name, answer] of answers) {
    if (scope.workspace && scope.workspace !== name) continue;
    const { part, keys: entries } = read(scope, name, answer);
    parts.set(name, part);
    keys.push(...entries);
  }
  const rows = limit(parts, keys, () => true);
  return describePage({ revision: 0, complete, workspaces: parts, rows, shown: Math.min(rows.length, 50) });
}

/** Replace exactly one checked contribution. Omitted keys may follow the
 * previous last key, even if that key's own workspace was just refused. */
export function replacePage(previous: PageKeys, name: string, answer: Answer | undefined, scope: Scope): View {
  if (!previous.workspaces.has(name)) throw new Error("Changed scope needs a fresh page");
  if (scope.workspace && scope.workspace !== name) throw new Error("Changed scope needs a fresh page");
  const parts = new Map(previous.workspaces);
  parts.delete(name);
  const omitted = [...parts.values()].some((part) => part.truncated);
  const last = previous.rows.at(-1);
  const keys = previous.rows.filter((row) => row.workspace !== name);
  const displayed = new Set(previous.rows.slice(0, previous.shown));
  if (answer) {
    const { part, keys: entries } = read(scope, name, answer);
    parts.set(name, part);
    keys.push(...entries);
  }
  const rows = limit(parts, keys, (row) => !omitted || row.workspace !== name || (!!last && newest(row, last) <= 0));
  let shown = 0;
  for (const row of rows) {
    if (shown === 50 || (row.workspace !== name && !displayed.has(row))) break;
    shown++;
  }
  return describePage({ revision: previous.revision + 1, workspaces: parts, complete: previous.complete, rows, shown });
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
