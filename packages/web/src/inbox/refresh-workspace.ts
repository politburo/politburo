import type { PersonalInbox } from "@politburo/core";
import type { InboxPage } from "./combined.ts";
import { type PageKeys, replacePage } from "./page-keys.ts";
import type { Scope } from "./query.ts";
import { readInbox } from "./reader.ts";

/** The caller has checked the session and opened the page for this exact scope.
 * A failed or crossed read supplies no update. Only a definite refusal removes
 * a contribution. Never recover by querying other workspaces from a hint. */
export async function refreshWorkspace({
  page,
  scope,
  workspace,
  read,
  knownTimeouts,
}: {
  readonly page: PageKeys;
  readonly scope: Scope;
  readonly workspace: string;
  readonly read: (workspace: string) => Promise<PersonalInbox | undefined>;
  readonly knownTimeouts?: ReadonlySet<string>;
}): Promise<
  | {
      readonly page: InboxPage;
      readonly view: ReturnType<typeof replacePage>;
      readonly entries: PersonalInbox["entries"];
    }
  | undefined
> {
  if (!page.workspaces.has(workspace) || (scope.workspace && workspace !== scope.workspace)) return undefined;
  const { inbox } = await readInbox(
    { admitted: [workspace], pending: [], unconfirmed: [] },
    { scope, settled: true, retry: false, read },
  );
  const checked = inbox.page();
  if (checked.missing.length) return undefined;
  const answer = checked.answers.get(workspace);
  const view = replacePage(page, workspace, answer, scope, knownTimeouts);
  const visible = new Set(
    view.rows
      .slice(0, view.shown)
      .filter((row) => row.workspace === workspace)
      .map((row) => row.delivery),
  );
  const entries = checked.entries.filter((row) => visible.has(row.delivery));
  return { view, entries, page: { ...checked, entries } };
}
