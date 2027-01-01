import { commandId, deliveryId, type PersonalMail, topologyName } from "@politburo/core";
import {
  type Choice,
  type InboxProgress,
  type InboxView,
  inboxPage,
  inboxPath,
  landingPage,
  PAGE_HEADERS,
  readHistory,
  readInbox,
  readScope,
} from "@politburo/web";
import { readBody } from "../request-body/request-body.ts";
import { BUNDLED_ASSETS } from "../web-view/bundled-assets.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";
import { conversationView, submitConversation } from "./conversation.ts";
import { proof } from "./form-proof.ts";
import { type Attempt, submitReply, unavailableReply } from "./reply.ts";
import type { InboxReports } from "./reports.ts";

const assets = {
  inbox: BUNDLED_ASSETS.inbox.path,
  passkeys: BUNDLED_ASSETS.passkeys.path,
  stylesheet: BUNDLED_ASSETS.stylesheet.path,
  turbo: BUNDLED_ASSETS.turbo.path,
};
export type Session = { readonly id: string; readonly person: string };
export type Directory = {
  readonly reports: InboxReports;
  readonly session: () => Promise<Session | undefined>;
  readonly candidates: () => Promise<readonly string[]>;
  readonly workspaces: {
    getByName(
      name: string,
    ): Pick<WorkspaceObject, "inboxFor" | "chooseMail" | "finishMail" | "sendReply" | "replyOutcomeFor">;
  };
  readonly turns: Map<string, { readonly progress: InboxProgress | undefined }>;
};
const encoder = new TextEncoder();
function refuse(status: number): Response {
  return new Response(null, { status, headers: PAGE_HEADERS });
}
function signedOut(): Response {
  return landingPage("signed-out", assets);
}

async function choose(
  request: Request,
  context: { readonly session: Session; readonly directory: Directory },
): Promise<Response> {
  const { session, directory } = context;
  const url = new URL(request.url);
  if (request.headers.get("origin") !== url.origin) return refuse(403);
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded")
    return refuse(400);
  const bytes = await readBody(request);
  if (!bytes) return refuse(400);
  if (url.search === "?reply=1") {
    if (bytes.length > 512 * 1024) return refuse(400);
    const result = await submitReply(new URLSearchParams(new TextDecoder().decode(bytes)), session, directory);
    if (result instanceof Response) return result;
    return render(result.params, directory, session, result.attempt);
  }
  if (url.searchParams.has("conversation")) {
    if (bytes.length > 8192) return refuse(400);
    return submitConversation({
      ...context,
      signedOut,
      url,
      form: new URLSearchParams(new TextDecoder().decode(bytes)),
    });
  }
  if (bytes.length > 512) return refuse(400);
  const form = new URLSearchParams(new TextDecoder().decode(bytes));
  const workspace = workspaceId(url.searchParams.get("in") ?? "");
  const delivery = deliveryId(url.searchParams.get("delivery") ?? "");
  const [nonce, via, stamp, extra] = (form.get("command") ?? "").split(":");
  const topology = topologyName(via ?? "");
  const expectedTopology = topologyName(stamp ?? "");
  const csrf = form.get("csrf");
  if (
    !workspace.ok ||
    !delivery.ok ||
    !nonce ||
    extra !== undefined ||
    url.searchParams.getAll("in").length !== 1 ||
    url.searchParams.getAll("delivery").length !== 1 ||
    !topology.ok ||
    !expectedTopology.ok ||
    form.size !== 2 ||
    !csrf ||
    !/^[a-f0-9]{64}$/.test(csrf)
  )
    return refuse(403);
  const expected = await proof(session, [
    nonce,
    workspace.value,
    delivery.value,
    topology.value,
    expectedTopology.value,
  ]);
  if (!crypto.subtle.timingSafeEqual(encoder.encode(csrf), encoder.encode(expected.reveal()))) return refuse(403);
  const id = commandId(`web-${nonce}`);
  if (!id.ok) return refuse(403);
  const scope = readScope(url.searchParams);
  if (!scope) return refuse(400);
  if ((await directory.session())?.id !== session.id) return signedOut();
  let location: string;
  try {
    const chosen = await directory.workspaces.getByName(workspace.value).chooseMail({
      caller: { kind: "person", person: session.person },
      delivery: delivery.value,
      topology: topology.value,
      expectedTopology: expectedTopology.value,
      route: "choose",
      commandId: id.value,
    });
    location = inboxPath(scope, chosen ? { in: workspace.value, delivery: delivery.value } : { notice: "unavailable" });
  } catch {
    location = inboxPath(scope, { notice: "uncertain" });
  }
  return new Response(null, { status: 303, headers: { ...PAGE_HEADERS, Location: location } });
}

export async function serveInbox(request: Request, directory: Directory): Promise<Response> {
  const session = await directory.session();
  if (!session) return signedOut();
  if (request.method === "POST") return choose(request, { directory, session });
  if (request.method !== "GET") return refuse(405);
  return render(new URL(request.url).searchParams, directory, session);
}
async function render(
  params: URLSearchParams,
  directory: Directory,
  session: Session,
  attempt?: Attempt,
): Promise<Response> {
  const scope = readScope(params);
  if (!scope || (scope.workspace && !workspaceId(scope.workspace).ok)) return refuse(400);
  const history = readHistory(params);
  const everything = params.get("everything") === "1";
  if (params.has("history") && !history) return refuse(400);
  const retry = params.get("retry") === "1";
  const { turns } = directory;
  const previous = turns.get(session.id)?.progress;
  const turn = { progress: previous };
  turns.delete(session.id);
  const oldest = turns.keys().next();
  if (turns.size >= 64 && !oldest.done) turns.delete(oldest.value);
  turns.set(session.id, turn);
  const candidates = await directory.candidates();
  const eligible = new Set(candidates.filter((name) => !scope.workspace || name === scope.workspace));
  const take = (names: readonly string[]) => names.filter((name) => eligible.delete(name));
  const admitted = take(previous?.admitted ?? []);
  const pending = [...take(previous?.pending ?? []), ...eligible];
  const unconfirmed = previous?.unconfirmed.filter((name) => pending.includes(name)) ?? [];
  const selectedName = params.get("in") ?? "";
  const delivery = deliveryId(params.get("delivery") ?? "");
  const { inbox, progress } = await readInbox(
    { admitted, pending, unconfirmed },
    {
      retry,
      ...(selectedName && delivery.ok ? { selected: selectedName } : {}),
      read: async (name) => {
        const before = scope.before.get(name);
        return directory.workspaces.getByName(name).inboxFor({
          caller: { kind: "person", id: session.person },
          ...(selectedName === name && delivery.ok
            ? { delivery: delivery.value, ...(everything ? { everything: true } : {}), ...(history ? { history } : {}) }
            : {}),
          ...(scope.topology ? { topology: scope.topology } : {}),
          ...(before ? { before } : {}),
        });
      },
    },
  );
  const page = inbox.page(scope.before);
  const choices = new Map<PersonalMail, Choice>();
  for (const mail of page.entries) {
    if (mail.state === "returned") continue;
    const via = page.answers.get(mail.workspace)?.admissionTopology;
    if (!via) throw new Error("Missing admission");
    const nonce = crypto.randomUUID();
    choices.set(mail, {
      command: [nonce, via, mail.topology].join(":"),
      csrf: await proof(session, [nonce, mail.workspace, mail.delivery, via, mail.topology]),
    });
  }
  let selection: InboxView["selection"];
  if (params.has("delivery") || params.has("in")) {
    selection = page.answers.get(selectedName)?.selection ?? "unavailable";
  } else if (params.get("notice") === "uncertain") selection = "uncertain";
  else if (params.has("notice")) selection = "unavailable";
  const conversation = page.answers.get(selectedName)?.conversation;
  const exchange =
    conversation && typeof selection === "object"
      ? await conversationView({
          session,
          ...(attempt ? { attempt } : {}),
          reports: directory.reports,
          reportId: params.get("report"),
          exchange: {
            conversation,
            selection,
            ...(everything ? { everything: true } : {}),
            ...(history ? { history } : {}),
          },
        })
      : undefined;
  const recovery =
    !exchange && attempt && ["pending", "retry", "sent", "refused"].includes(attempt.state)
      ? await unavailableReply(session, attempt, everything)
      : undefined;
  const current = await directory.session();
  if (current?.id !== session.id || current.person !== session.person || turns.get(session.id) !== turn)
    return signedOut();
  // Narrowing the list does not revoke earlier admissions elsewhere.
  // Retain only scheduling hints, never rows or counts from another page.
  const outside = (names: readonly string[] = []) =>
    scope.workspace ? names.filter((name) => name !== scope.workspace && candidates.includes(name)) : [];
  turns.set(session.id, {
    progress: {
      admitted: [...progress.admitted, ...outside(previous?.admitted)],
      pending: [...progress.pending, ...outside(previous?.pending)],
      unconfirmed: [...progress.unconfirmed, ...outside(previous?.unconfirmed)],
    },
  });
  return inboxPage(
    {
      page,
      person: session.person,
      scope,
      choices,
      unconfirmed: progress.unconfirmed,
      ...(selection ? { selection } : {}),
      ...(exchange ? { exchange } : {}),
      ...(recovery ? { recovery, selection: "unavailable" as const } : {}),
    },
    assets,
  );
}
