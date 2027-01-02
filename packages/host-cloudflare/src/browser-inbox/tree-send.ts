import {
  browserSendRequest,
  holdsStandingInvite,
  isMessageReference,
  measureBody,
  type Secret,
  type WorkspaceTree,
} from "@politburo/core";
import { PAGE_HEADERS, type ReplyView } from "@politburo/web";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";
import type { Session } from "./browser-inbox.ts";
import { proof } from "./form-proof.ts";

export type Address = {
  workspace: string;
  topology: string;
  position: string;
  numbered: boolean;
};
type Fields = Pick<ReplyView, "body" | "kind" | "reference">;
export type Attempt = Fields & Pick<ReplyView, "state" | "id" | "notice"> & { destination: string };
type Target = NonNullable<WorkspaceTree["target"]>;

function binding(address: Address, destination: string) {
  return [address.workspace, address.topology, address.position, destination];
}

function signed(session: Session, address: Address, destination: string, id: string, state: string, fields: Fields) {
  const values = ["tree-send", ...binding(address, destination), id];
  if (state === "retry" || state === "pending") values.push(state, fields.kind, fields.body, fields.reference);
  return proof(session, values);
}

const encoder = new TextEncoder();
function matches(given: string, expected: Secret<string>) {
  return (
    /^[a-f0-9]{64}$/.test(given) &&
    crypto.subtle.timingSafeEqual(encoder.encode(given), encoder.encode(expected.reveal()))
  );
}

// The tab can find a pending send after takeover, without sharing fields
// with the successor. This proof authorizes only an outcome read.
export async function recovery(session: Session, address: Address): Promise<{ prefix: string; check: Secret<string> }> {
  const scope = [address.workspace, address.topology, address.position];
  return {
    prefix: (await proof(session, ["tree-send-tab", ...scope])).reveal(),
    check: await proof(session, [address.numbered ? "tree-send-position" : "tree-send-previous", ...scope]),
  };
}

export async function compose(
  session: Session,
  address: Address,
  target?: Target,
  attempt?: Attempt,
): Promise<ReplyView | undefined> {
  const current = target?.to.kind === "session" ? String(target.to.generation) : target ? "position" : undefined;
  const destination = attempt?.destination ?? current;
  if (!destination) return undefined;
  const changed = current !== destination;
  const stale = changed && attempt?.state === "retry";
  const state = stale ? "pending" : (attempt?.state ?? "write");
  const checking = state === "pending" || state === "retry";
  const id = attempt?.id ?? `web-${crypto.randomUUID()}`;
  const fields: Fields = attempt && state !== "sent" ? attempt : { kind: "inform", body: "", reference: "" };
  return {
    ...fields,
    label: destination === "position" ? "position" : `session ${destination}`,
    state,
    id,
    previous: attempt?.id ?? "",
    command: `${destination}:${id}`,
    csrf: await signed(session, address, destination, id, state, fields),
    draft: `${(await recovery(session, address)).prefix}.${destination}`,
    fresh: false,
    readOnly: state === "sent" || state === "refused" || (changed && !checking),
    notice: stale
      ? "No answer recorded for this earlier session. Check again or copy your text."
      : changed && !checking && state !== "sent"
        ? "The recipient changed. Choose again before sending."
        : (attempt?.notice ?? ""),
  };
}

/** Only a fresh, session-bound form may submit. A recovery first reads the original outcome. */
export async function submitSend(
  form: URLSearchParams,
  session: Session,
  address: Address,
  object: Pick<WorkspaceObject, "sendTreeMessage" | "sendOutcomeFor">,
): Promise<Attempt | Response> {
  const deny = () => new Response(null, { status: 403, headers: PAGE_HEADERS });
  const keys = ["command", "csrf", "body", "reference", "kind", "action", "attempt"];
  if (form.size !== keys.length || keys.some((key) => !form.has(key))) return deny();
  const [destination, nonce, ...extra] = (form.get("command") ?? "").split(":");
  const action = form.get("action");
  const body = (form.get("body") ?? "").replace(/\r\n?/g, "\n");
  const reference = form.get("reference") ?? "";
  const kind = form.get("kind");
  const stored = form.get("attempt");
  const id = action === "recover" ? stored : nonce;
  if (
    !id ||
    !nonce ||
    !/^web-[a-f0-9-]{36}$/.test(id) ||
    extra.length ||
    !destination ||
    (address.numbered ? destination !== "position" : !/^[1-9]\d*$/.test(destination)) ||
    (kind !== "inform" && kind !== "direct") ||
    holdsStandingInvite(body) ||
    holdsStandingInvite(reference)
  )
    return deny();
  const fields = { kind, body, reference } as const;
  const valid = async (state: string) =>
    matches(form.get("csrf") ?? "", await signed(session, address, destination, nonce, state, fields));
  if (action === "previous") {
    if (stored || !matches(form.get("csrf") ?? "", (await recovery(session, address)).check)) return deny();
  } else if (action === "send" || action === "recover") {
    if ((action === "send" && stored) || !(await valid("write"))) return deny();
  } else if (
    stored ||
    !(
      (action === "check" && (await valid("pending"))) ||
      ((action === "check" || action === "retry") && (await valid("retry")))
    )
  )
    return deny();
  const show = (state: Attempt["state"], notice: string): Attempt => ({ ...fields, state, id, destination, notice });
  if (!measureBody(body).ok || body.includes("\0"))
    return show("invalid", "Enter a message of up to 64 KiB without null characters.");
  if (reference && !isMessageReference(reference))
    return show("reference", "Enter a valid reference or leave it blank.");
  const { position, topology, workspace } = address;
  const parsed = browserSendRequest.safeParse({
    topology,
    commandId: id,
    kind,
    body,
    ...(reference ? { reference } : {}),
    to: address.numbered
      ? { kind: "position", position }
      : { kind: "session", position, generation: Number(destination) },
  });
  if (!parsed.success) return deny();
  const request = { workspace, caller: { kind: "person" as const, id: session.person }, input: parsed.data };
  const sent = (waiting: boolean) => show("sent", waiting ? "Message waiting for reopening." : "Message sent.");
  if (action === "send" || action === "retry") {
    const answer = await object.sendTreeMessage(request).catch(() => undefined);
    if (answer === "sent" || answer === "waiting") return sent(answer === "waiting");
  }
  const outcome = await object.sendOutcomeFor(request).catch(() => undefined);
  if (outcome?.kind === "sent") return sent(outcome.closedAt !== undefined);
  if (outcome?.kind === "unknown") return show("retry", "No answer recorded yet. Retry only this exact message.");
  if (outcome?.kind === "refused")
    return show("refused", "Message refused. Check the recipient and your permissions before writing again.");
  return show("pending", "Check the result before trying again.");
}
