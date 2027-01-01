import {
  deliveryId,
  holdsStandingInvite,
  isMessageReference,
  measureBody,
  replyRequest,
  type Secret,
} from "@politburo/core";
import { displayedCopies, type Exchange, PAGE_HEADERS, type ReplyView } from "@politburo/web";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { Directory, Session } from "./browser-inbox.ts";
import { proof } from "./form-proof.ts";

const encoder = new TextEncoder();
const deny = () => new Response(null, { status: 403, headers: PAGE_HEADERS });
function valid(given: string, expected: Secret<string>) {
  return (
    /^[a-f0-9]{64}$/.test(given) &&
    crypto.subtle.timingSafeEqual(encoder.encode(given), encoder.encode(expected.reveal()))
  );
}
type Fields = Pick<ReplyView, "kind" | "body" | "reference">;
export type Attempt = Fields & Pick<ReplyView, "notice" | "state"> & { source: string; id: string };
function seal(session: Session, command: string, state: string, fields: Fields) {
  return proof(session, ["reply-result", command, state, fields.kind, fields.body, fields.reference]);
}
// Only echo fields authenticated by submitReply. A failed mailbox read
// cannot supply a label, a new target or permission for an identical retry.
export async function unavailableReply(session: Session, attempt: Attempt, everything: boolean): Promise<ReplyView> {
  const { source, id, body, kind, reference } = attempt;
  const command = [source, everything ? "all" : "one", id].join(":");
  const confirmed = attempt.state === "sent" || attempt.state === "refused";
  return {
    body,
    kind,
    reference,
    id,
    command,
    state: confirmed ? attempt.state : "pending",
    readOnly: confirmed,
    label: "",
    previous: id,
    fresh: false,
    notice: confirmed ? attempt.notice : "Check the result before trying again.",
    draft: (await proof(session, ["reply-tab", source])).reveal(),
    csrf: await seal(session, command, "pending", attempt),
  };
}
export async function replyFor(
  session: Session,
  exchange: Exchange,
  attempt?: Attempt,
): Promise<Pick<import("@politburo/web").ConversationView, "reply">> {
  const copy = exchange.selection.entry;
  if (copy.state === "returned" || copy.sender.kind !== "position") return {};
  const { workspace, topology, delivery } = copy;
  const { position, generation } = copy.sender;
  const source = [workspace, topology, delivery, position, generation].join(":");
  const previous = attempt?.source === source ? attempt : undefined;
  const state = previous?.state ?? "write";
  const pending = state === "pending" || state === "retry";
  const id = pending && previous ? previous.id : `web-${crypto.randomUUID()}`;
  const command = [source, exchange.everything ? "all" : "one", id].join(":");
  const current = displayedCopies(exchange).get(delivery);
  const fields: Fields =
    previous && state !== "sent"
      ? { kind: previous.kind, body: previous.body, reference: previous.reference }
      : { kind: "inform", body: "", reference: "" };
  return {
    reply: {
      ...fields,
      state,
      command,
      id,
      label: copy.key ?? "Unknown position",
      notice: previous?.notice ?? "",
      fresh: current === "created" || current === "handed_over",
      draft: (await proof(session, ["reply-tab", source])).reveal(),
      previous: previous?.id ?? "",
      csrf: pending ? await seal(session, command, state, fields) : await proof(session, ["reply", command]),
    },
  };
}

export async function submitReply(
  form: URLSearchParams,
  session: Session,
  directory: Directory,
  filter: string | undefined,
): Promise<Response | { params: Record<string, string>; attempt: Attempt }> {
  const names = ["command", "csrf", "body", "kind", "reference", "action", "attempt"];
  if (form.size !== names.length || names.some((name) => !form.has(name))) return deny();
  const command = form.get("command") ?? "";
  const csrf = form.get("csrf") ?? "";
  const action = form.get("action");
  const [name, topology, delivery, position, generation, scope, nonce] = command.split(":");
  const workspace = workspaceId(name ?? "");
  const copy = deliveryId(delivery ?? "");
  const kind = form.get("kind");
  const body = (form.get("body") ?? "").replace(/\r\n?/g, "\n");
  const reference = form.get("reference") ?? "";
  const stored = form.get("attempt");
  const id = action === "recover" ? stored : nonce;
  if (
    !workspace.ok ||
    (filter !== undefined && filter !== workspace.value) ||
    !copy.ok ||
    !id ||
    !/^web-[a-f0-9-]{36}$/.test(id) ||
    !position ||
    !topology ||
    !generation ||
    (kind !== "direct" && kind !== "inform") ||
    holdsStandingInvite(body) ||
    holdsStandingInvite(reference)
  )
    return deny();
  const fields = { body, reference, kind } as const;
  if (action === "send" || action === "recover") {
    if ((action === "send" && stored) || !valid(csrf, await proof(session, ["reply", command]))) return deny();
  } else {
    const retry =
      (action === "retry" || action === "check") && valid(csrf, await seal(session, command, "retry", fields));
    const check = action === "check" && valid(csrf, await seal(session, command, "pending", fields));
    if (!retry && !check) return deny();
  }
  if ((await directory.session())?.id !== session.id) return deny();
  const source = [name, topology, delivery, position, generation].join(":");
  const params = {
    in: workspace.value,
    delivery: copy.value,
    ...(scope === "all" ? { everything: "1" } : {}),
  };
  const show = (state: Attempt["state"], notice = "") => ({
    params,
    attempt: { source, id, state, notice, ...fields },
  });
  const preflight = () => {
    if (!measureBody(body).ok || body.includes("\0"))
      return show("invalid", "Enter a message of up to 64 KiB without null characters.");
    if (reference && !isMessageReference(reference))
      return show("reference", "Enter a valid reference or leave it blank.");
    return undefined;
  };
  if (action === "send") {
    const error = preflight();
    if (error) return error;
  }
  const parsed = replyRequest.safeParse({
    body,
    kind,
    ...(reference ? { reference } : {}),
    commandId: id,
    topology,
    source: copy.value,
    to: { kind: "session", position, generation: Number(generation) },
  });
  if (!parsed.success) return deny();
  const object = directory.workspaces.getByName(workspace.value);
  const request = {
    workspace: workspace.value,
    caller: { kind: "person", id: session.person } as const,
    input: parsed.data,
  };
  if (action === "send" || action === "retry") {
    try {
      const sent = await object.sendReply(request);
      if (sent === "sent" || sent === "waiting")
        return show("sent", sent === "waiting" ? "Reply waiting for reopening." : "Reply sent.");
    } catch {
      // A transport failure can follow a commit. Only the stored answer establishes the result.
    }
  }
  const outcome = await object.replyOutcomeFor(request).catch(() => undefined);
  if (!outcome || outcome.kind === "changed") return show("pending", "Check the result before trying again.");
  if (outcome.kind === "unknown")
    return preflight() ?? show("retry", "No answer recorded yet. Try only this exact reply again.");
  if (outcome.kind === "sent")
    return show("sent", outcome.closedAt === undefined ? "Reply sent." : "Reply waiting for reopening.");
  if (outcome.kind !== "refused") return show("pending", "Check the result before trying again.");
  return show(
    "refused",
    outcome.error.code === "message_recipient_session_not_current"
      ? "A new session may hold this position. Your reply was not sent."
      : outcome.error.code === "send_not_authorised"
        ? "You don’t have permission to send this reply."
        : "Reply refused. Check your permissions and message.",
  );
}
