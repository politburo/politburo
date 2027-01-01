import { commandId, type DeliveryId, deliveryId, topologyName } from "@politburo/core";
import {
  type Choice,
  type ConversationView,
  displayedCopies,
  type Exchange,
  historyValue,
  inboxPath,
  PAGE_HEADERS,
  readHistory,
  readScope,
} from "@politburo/web";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { Directory, Session } from "./browser-inbox.ts";
import { proof } from "./form-proof.ts";
import { type Attempt as ReplyAttempt, replyFor } from "./reply.ts";
import type { Attempt, InboxReports, Report } from "./reports.ts";

const encoder = new TextEncoder();
const failed = () => new Response(null, { status: 403, headers: PAGE_HEADERS });

export async function conversationView(input: {
  readonly session: Session;
  readonly exchange: Exchange;
  readonly attempt?: ReplyAttempt;
  readonly reports: InboxReports;
  readonly reportId: string | null;
}): Promise<ConversationView> {
  const { session, exchange, reportId, reports } = input;
  const { selection, conversation, history } = exchange;
  const { workspace, delivery, topology } = selection.entry;
  const via = conversation.admissionTopology;
  const binding = await proof(session, [
    "thread",
    workspace,
    delivery,
    topology,
    via,
    exchange.everything ? "all" : "selected",
    history ? historyValue(history) : "",
  ]);
  const report = reportId ? reports.read(reportId, binding.reveal()) : undefined;
  async function form(action: Report["action"], attempts: readonly Attempt[], previous = ""): Promise<Choice> {
    const command = [action, topology, via, previous, ...attempts.map((a) => `${a.delivery}.${a.nonce}`)].join(":");
    return { command, csrf: await proof(session, ["act", binding.reveal(), command]) };
  }
  const copies = displayedCopies(exchange);
  const done = new Map<DeliveryId, Choice>();
  const retries = new Map<DeliveryId, Choice>();
  const pending: Attempt[] = [];
  for (const [id, state] of copies) {
    const old = report?.failures.find((a) => a.delivery === id);
    const attempt = { delivery: id, nonce: crypto.randomUUID() };
    if (state === "receipt_acked") done.set(id, await form("done", [report?.action === "done" && old ? old : attempt]));
    if (state === "created" || state === "handed_over")
      pending.push(report?.action === "receive" && old ? old : attempt);
  }
  // A newer arrival can push an attempted delivery off this page. Its retry
  // is still exactly one previously displayed copy in this admitted scope.
  if (report?.action === "receive" && reportId) {
    for (const attempt of report.failures) {
      const state = copies.get(attempt.delivery);
      if (state !== "done" && state !== "receipt_acked")
        retries.set(attempt.delivery, await form("receive", [attempt], reportId));
    }
  }
  return {
    ...exchange,
    ...(await replyFor(session, exchange, input.attempt)),
    done,
    retries,
    ...(pending.length ? { receive: await form("receive", pending) } : {}),
    ...(reportId !== null ? { notice: outcome(report) } : {}),
  };
}

function outcome(report: Report | undefined): string {
  if (!report) return "Result unconfirmed. Check the current message states before trying again.";
  if (report.action === "done")
    return report.failures.length
      ? "Done unconfirmed. Check the message before trying again."
      : "Marked done with the message.";
  const failedCount = report.failures.length;
  const marked = report.count - failedCount;
  return [
    marked ? `${marked} ${marked === 1 ? "message" : "messages"} marked received.` : "",
    failedCount
      ? `We don't know if ${failedCount} ${failedCount === 1 ? "message was" : "messages were"} marked received.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function attemptsFrom(items: readonly string[]): Attempt[] | undefined {
  if (!items.length || items.length > 51) return undefined;
  const attempts: Attempt[] = [];
  for (const item of items) {
    const [copy, nonce, extra] = item.split(".");
    const delivery = deliveryId(copy ?? "");
    if (!delivery.ok || !nonce || !commandId(`web-${nonce}`).ok || extra !== undefined) return undefined;
    attempts.push({ delivery: delivery.value, nonce });
  }
  return attempts;
}

export async function submitConversation(input: {
  readonly signedOut: () => Response;
  readonly directory: Directory;
  readonly session: Session;
  readonly url: URL;
  readonly form: URLSearchParams;
}): Promise<Response> {
  const { directory, session, url, form } = input;
  const params = url.searchParams;
  const scope = readScope(params);
  const history = readHistory(params);
  const everything = params.get("everything") === "1";
  const workspace = workspaceId(params.get("in") ?? "");
  const selected = deliveryId(params.get("delivery") ?? "");
  const command = form.get("command") ?? "";
  const csrf = form.get("csrf") ?? "";
  const [action, stamp, via, previous, ...items] = command.split(":");
  const topology = topologyName(stamp ?? "");
  const admission = topologyName(via ?? "");
  const attempts = attemptsFrom(items);
  if (
    !scope ||
    (params.has("history") && !history) ||
    !workspace.ok ||
    !selected.ok ||
    params.getAll("in").length !== 1 ||
    params.getAll("delivery").length !== 1 ||
    !admission.ok ||
    !topology.ok ||
    !attempts ||
    (action !== "receive" && action !== "done") ||
    ((action === "done" || previous) && attempts.length !== 1) ||
    form.size !== 2 ||
    !/^[a-f0-9]{64}$/.test(csrf)
  )
    return failed();
  const binding = await proof(session, [
    "thread",
    workspace.value,
    selected.value,
    topology.value,
    admission.value,
    everything ? "all" : "selected",
    history ? historyValue(history) : "",
  ]);
  const expected = await proof(session, ["act", binding.reveal(), command]);
  if (!crypto.subtle.timingSafeEqual(encoder.encode(csrf), encoder.encode(expected.reveal()))) return failed();
  const prior = previous ? directory.reports.read(previous, binding.reveal()) : undefined;
  const failures = prior?.failures.filter((a) => a.delivery !== attempts[0]?.delivery) ?? [];
  // Serial requests keep the batch bounded and each receipt independent.
  for (const attempt of attempts) {
    const id = commandId(`web-${attempt.nonce}`);
    if (!id.ok) return failed();
    if ((await directory.session())?.id !== session.id) return input.signedOut();
    const request = {
      caller: { kind: "person" as const, person: session.person },
      topology: admission.value,
      delivery: attempt.delivery,
      commandId: id.value,
    };
    try {
      const target = directory.workspaces.getByName(workspace.value);
      const ok =
        action === "done"
          ? await target.finishMail(request)
          : await target.chooseMail({ ...request, route: "mark_received", expectedTopology: topology.value });
      if (!ok) failures.push(attempt);
    } catch {
      failures.push(attempt);
    }
  }
  const report = directory.reports.save({
    binding: binding.reveal(),
    action,
    failures,
    count: prior?.count ?? attempts.length,
  });
  const location = inboxPath(scope, {
    in: workspace.value,
    delivery: selected.value,
    report,
    ...(everything ? { everything: "1" } : {}),
    ...(history ? { history: historyValue(history) } : {}),
  });
  return new Response(null, { status: 303, headers: { ...PAGE_HEADERS, Location: location } });
}
