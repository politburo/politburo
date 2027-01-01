import type { PersonalCursor, PersonalDelivery, PersonalInbox, PersonalMail } from "@politburo/core";
import type { BrowserConversation } from "./conversation.ts";
import type { Scope } from "./query.ts";
export type Contribution = PersonalInbox & {
  readonly selection?: PersonalDelivery;
  readonly conversation?: BrowserConversation;
};
export type Boundaries = ReadonlyMap<string, PersonalCursor>;
export type InboxPage = {
  readonly entries: readonly PersonalMail[];
  readonly count: Count;
  readonly retry: Scope;
  readonly admitted: readonly string[];
  readonly missing: readonly string[];
  readonly older: Boundaries;
  readonly more: boolean;
  readonly answers: ReadonlyMap<string, Contribution>;
};

export function newest(
  a: Pick<PersonalMail, "workspace" | "cursor">,
  b: Pick<PersonalMail, "workspace" | "cursor">,
): number {
  return (
    b.cursor.at - a.cursor.at ||
    (a.workspace === b.workspace ? b.cursor.sequence - a.cursor.sequence : a.workspace < b.workspace ? -1 : 1)
  );
}

type Discovery = {
  readonly scope: Scope;
  readonly settled: boolean;
  readonly candidates: ReadonlyMap<string, "hint" | "previous" | "unchecked">;
};
type Result = Contribution | "timeout" | undefined;
type Count = { readonly kind: "known" | "subtotal"; readonly unread: number } | { readonly kind: "unavailable" };

/** One request. Absent results have not started. An explicit undefined is a refusal. */
export class Inbox {
  readonly #discovery: Discovery;
  readonly #results: Map<string, Result>;

  constructor(discovery: Discovery, results: ReadonlyMap<string, Result> = new Map()) {
    const { scope, candidates, settled } = discovery;
    this.#discovery = {
      scope: { ...scope, before: structuredClone(new Map(scope.before)) },
      candidates: new Map(
        [...candidates].filter(([name]) => scope.workspace === undefined || scope.workspace === name),
      ),
      settled,
    };
    this.#results = structuredClone(new Map(results));
  }

  withAnswer(name: string, result: Result): Inbox {
    // Only the new answer crosses the ownership boundary. Earlier answers stay private.
    const next = new Inbox(this.#discovery);
    for (const [workspace, answer] of this.#results) next.#results.set(workspace, answer);
    next.#results.set(name, structuredClone(result));
    return next;
  }

  page(): InboxPage {
    const { scope, candidates, settled } = this.#discovery;
    const answers = new Map<string, Contribution>();
    const missing: string[] = [];
    const before = new Map<string, PersonalCursor>();
    let complete = settled;
    for (const [name, source] of candidates) {
      const result = this.#results.get(name);
      if (result === undefined && this.#results.has(name)) continue;
      if (result && result !== "timeout" && matches(result, name, scope)) {
        answers.set(name, result);
      } else {
        complete = false;
        if (source === "unchecked") continue;
        missing.push(name);
      }
      const start = scope.before.get(name);
      if (start) before.set(name, start);
    }
    const { unread, ...page } = merge(answers, before);
    const count: Count = complete
      ? { kind: "known", unread }
      : answers.size
        ? { kind: "subtotal", unread }
        : { kind: "unavailable" };
    const { workspace, topology } = scope;
    const retry = {
      before,
      ...(topology ? { topology } : {}),
      ...(workspace && (answers.has(workspace) || missing.includes(workspace)) ? { workspace } : {}),
    };
    // Copy as one graph so rows and their answers still agree by identity within a page.
    return structuredClone({ ...page, missing, count, retry });
  }
}

// A crossed list cannot supply a scoped count. A selected message is a separate read.
function matches(answer: Contribution, name: string, scope: Scope): boolean {
  if (answer.selection && answer.selection.entry.workspace !== name) return false;
  return answer.entries.every(
    (row) => row.workspace === name && (scope.topology === undefined || row.topology === scope.topology),
  );
}

function merge(answers: ReadonlyMap<string, Contribution>, before: Boundaries) {
  const older = new Map(before);
  let unread = 0,
    more = false;
  const rows: PersonalMail[] = [];
  for (const answer of answers.values()) {
    unread += answer.unread;
    more ||= answer.more;
    const seen = new Set<string>();
    for (const entry of answer.entries) {
      if (!seen.has(entry.delivery)) rows.push(entry);
      seen.add(entry.delivery);
    }
  }
  const entries = rows.sort(newest).slice(0, 50);
  for (const entry of entries) older.set(entry.workspace, entry.cursor);
  return {
    entries,
    unread,
    older,
    more: more || rows.length > entries.length,
    admitted: [...answers.keys()].sort(),
    answers,
  };
}
