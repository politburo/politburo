import { deliveryId, REQUEST_BODY_MAX_BYTES } from "@politburo/core";
import {
  collectPage,
  type InboxPage,
  inboxFragment,
  inboxPath,
  PAGE_HEADERS,
  type PageKeys,
  readHistory,
  readScope,
  refreshWorkspace,
  type Scope,
} from "@politburo/web";
import { readBody } from "../request-body/request-body.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { Directory, Session } from "./browser-inbox.ts";
import { conversationView } from "./conversation.ts";
import { proof } from "./form-proof.ts";
import { openPage, sealPage } from "./page-snapshot.ts";
import { rowChoices } from "./row-choices.ts";

type Context = { readonly session: Session; readonly scope: Scope; readonly page: string };
const encoder = new TextEncoder();
function fail(status: number) {
  return new Response(null, { status, headers: PAGE_HEADERS });
}

export function pageScope(params: URLSearchParams): Scope | undefined {
  if (
    params.getAll("live").length !== 1 ||
    params.getAll("workspace").length > 1 ||
    params.getAll("topology").length > 1
  )
    return undefined;
  for (const key of params.keys())
    if (!["live", "workspace", "topology", "before", "segment", "combined"].includes(key)) return undefined;
  const scope = readScope(params);
  if (
    !scope ||
    (params.has("workspace") && !workspaceId(scope.workspace ?? "").ok) ||
    (params.has("topology") && !scope.topology)
  )
    return undefined;
  return scope;
}

// Navigation for known timeouts is separate from the snapshot. Only names
// already present in this tab's query can carry a start to the next page.
async function stamp(context: Context, value: string, missing: string) {
  return (
    await proof(context.session, ["refresh-inbox-v1", context.page, inboxPath(context.scope), value, missing])
  ).reveal();
}
async function fields(context: Context, keys: PageKeys, missing: string) {
  const snapshot = await sealPage(context, keys);
  if (!snapshot) return undefined;
  return {
    page: context.page,
    revision: keys.revision,
    snapshot,
    missing,
    csrf: await stamp(context, snapshot, missing),
  };
}

export async function readerProof(session: Session, requested: Scope): Promise<string> {
  return (await proof(session, ["inbox-continuity-v1", inboxPath(requested)])).reveal();
}

export async function startPage(session: Session, requested: Scope, initial: InboxPage): Promise<Response> {
  // Dropping a refused workspace must not turn the last combined cursor
  // into a fresh To deal with request when the signed form round-trips.
  const scope: Scope =
    !requested.segment && !initial.retry.before.size ? { ...initial.retry, combined: true } : initial.retry;
  const context = { session, scope, page: crypto.randomUUID() };
  const missing = initial.missing.filter((name) => scope.before.has(name));
  const view = collectPage(scope, initial.answers, initial.count.kind === "known", new Set(missing));
  const form = await fields(context, view, missing.join(","));
  if (!form) return fail(409);
  return Response.json(
    {
      form,
      coverage: initial.count.kind,
      reportsCapacity: true,
      continuity: await readerProof(session, requested),
      refresh: inboxPath(scope, { live: "refresh" }),
      sockets: initial.admitted.map((workspace) => ({
        workspace,
        address: inboxPath({ workspace, before: new Map() }, { live: "socket" }),
      })),
      rows: view.rows.slice(0, view.shown).map(({ workspace, delivery }) => ({ workspace, delivery })),
    },
    { headers: PAGE_HEADERS },
  );
}

export async function updatePage(
  request: Request,
  directory: Directory,
  session: Session,
  scope: Scope,
): Promise<Response> {
  if (request.headers.get("origin") !== new URL(request.url).origin) return fail(403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded")
    return fail(400);
  const bytes = await readBody(request);
  if (!bytes || bytes.byteLength > REQUEST_BODY_MAX_BYTES) return fail(400);
  const form = new URLSearchParams(new TextDecoder().decode(bytes));
  const page = form.get("page"),
    snapshot = form.get("snapshot"),
    missing = form.get("missing"),
    csrf = form.get("csrf"),
    workspace = form.get("workspace"),
    revision = form.get("revision");
  if (
    form.size !==
      6 +
        Number(form.has("delivery")) +
        Number(form.has("history")) +
        Number(form.has("everything")) +
        Number(form.has("report")) ||
    !page ||
    !snapshot ||
    missing === null ||
    !csrf ||
    !workspace ||
    revision === null ||
    !workspaceId(workspace).ok ||
    !/^[a-f0-9]{64}$/.test(csrf)
  )
    return fail(400);
  const selected = deliveryId(form.get("delivery") ?? "");
  const history = readHistory(form);
  const everything = form.get("everything") === "1";
  if (
    (form.has("history") && !history) ||
    (form.has("everything") && !everything) ||
    ((form.has("delivery") || history || everything || form.has("report")) && !selected.ok)
  )
    return fail(400);
  const detail = selected.ok
    ? {
        delivery: selected.value,
        ...(history ? { history } : {}),
        ...(everything ? { everything: true as const } : {}),
      }
    : {};
  const context = { session, scope, page };
  const expected = await stamp(context, snapshot, missing);
  if (!crypto.subtle.timingSafeEqual(encoder.encode(expected), encoder.encode(csrf))) return fail(403);
  const previous = await openPage(context, snapshot);
  if (!previous || String(previous.revision) !== revision || !previous.workspaces.has(workspace)) return fail(409);
  const before = scope.before.get(workspace);
  const change = await refreshWorkspace({
    page: previous,
    workspace,
    scope,
    knownTimeouts: new Set(missing ? missing.split(",") : []),
    read: async (name) =>
      directory.workspaces.getByName(name).inboxFor({
        caller: { kind: "person", id: session.person },
        ...detail,
        ...(scope.segment ? { segment: scope.segment } : {}),
        ...(scope.topology ? { topology: scope.topology } : {}),
        ...(before ? { before } : {}),
      }),
  });
  const next = change && (await fields(context, change.view, missing));
  const answer = change?.page.answers.get(workspace);
  const selection = selected.ok && answer?.selection?.entry.delivery === selected.value ? answer.selection : undefined;
  const exchange =
    selection && answer?.conversation
      ? await conversationView({
          session,
          reports: directory.reports,
          reportId: form.get("report"),
          exchange: {
            selection,
            conversation: answer.conversation,
            ...(everything ? { everything: true } : {}),
            ...(history ? { history } : {}),
          },
        })
      : undefined;
  const fragment =
    change && answer
      ? inboxFragment({
          // The body comes from one checked workspace. Links keep all
          // surviving signed starts so opening it cannot restart a neighbour.
          page: {
            ...change.page,
            admitted: [...change.view.workspaces.keys()],
            missing: missing ? missing.split(",") : [],
          },
          person: session.person,
          scope,
          choices: await rowChoices(session, change.page, scope),
          ...(selection ? { selection } : {}),
          ...(exchange ? { exchange } : {}),
        })
      : undefined;
  const current = await directory.session();
  if (current?.id !== session.id || current.person !== session.person) return fail(401);
  if (!change) return fail(503);
  if (!next) return fail(409);
  const { view, entries } = change;
  return Response.json(
    {
      form: next,
      parent: previous.revision,
      parentProof: csrf,
      workspace,
      removed: !view.workspaces.has(workspace),
      entries,
      fragment,
      rows: view.rows.slice(0, view.shown).map(({ workspace, delivery }) => ({ workspace, delivery })),
      unread: view.unread ?? null,
      warning: view.warning,
      refresh: view.refresh,
      empty: view.empty,
      older: view.older ? inboxPath({ ...scope, before: view.older }) : null,
    },
    { headers: PAGE_HEADERS },
  );
}
