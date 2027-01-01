import type { PersonalCursor, PersonalDelivery, PersonalInbox, PersonalMail } from "@politburo/core";
import type { BrowserConversation } from "./conversation.ts";
export type Contribution = PersonalInbox & {
  readonly selection?: PersonalDelivery;
  readonly conversation?: BrowserConversation;
};
export type Boundaries = ReadonlyMap<string, PersonalCursor>;
export type InboxPage = {
  readonly entries: readonly PersonalMail[];
  readonly unread: number;
  readonly admitted: readonly string[];
  readonly missing: readonly string[];
  readonly older: Boundaries;
  readonly more: boolean;
  readonly answers: ReadonlyMap<string, Contribution>;
};

function newest(a: PersonalMail, b: PersonalMail): number {
  return (
    b.cursor.at - a.cursor.at ||
    (a.workspace === b.workspace ? b.cursor.sequence - a.cursor.sequence : a.workspace < b.workspace ? -1 : 1)
  );
}

/** A refusal settles a candidate without disclosing its name. A timeout leaves it missing. */
export class CombinedInbox {
  readonly #names: readonly string[];
  readonly #answers: ReadonlyMap<string, Contribution | undefined>;
  constructor(names: readonly string[], answers: ReadonlyMap<string, Contribution | undefined> = new Map()) {
    this.#names = [...new Set(names)];
    this.#answers = new Map(answers);
  }
  withAnswer(name: string, answer: Contribution | undefined): CombinedInbox {
    return new CombinedInbox(this.#names, new Map(this.#answers).set(name, answer));
  }
  page(before: Boundaries = new Map()): InboxPage {
    const answers = new Map<string, Contribution>();
    const missing: string[] = [];
    const older = new Map<string, PersonalCursor>();
    let unread = 0,
      more = false;
    const rows: PersonalMail[] = [];
    for (const name of this.#names) {
      const answer = this.#answers.get(name);
      if (!answer && this.#answers.has(name)) continue;
      const start = before.get(name);
      if (start) older.set(name, start);
      if (!answer) {
        missing.push(name);
        continue;
      }
      answers.set(name, answer);
      unread += answer.unread;
      more ||= answer.more;
      rows.push(...answer.entries);
    }
    const entries = rows.sort(newest).slice(0, 50);
    for (const entry of entries) older.set(entry.workspace, entry.cursor);
    return {
      entries,
      unread,
      missing,
      older,
      more: more || rows.length > entries.length,
      admitted: [...answers.keys()].sort(),
      answers,
    };
  }
}
