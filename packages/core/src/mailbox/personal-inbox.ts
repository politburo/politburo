import { Delivery } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { Caller } from "../identity/identity.ts";
import {
  type InboxEntry,
  type PersonalRow,
  type PersonalSegment,
  personalRow,
  personalRows,
  type ReturnEntry,
} from "../inbox/inbox.ts";
import { listeningOf, pageContacts } from "../last-heard/last-heard.ts";
import { readMessageBody } from "../message-body/message-body.ts";
import type { MessageId } from "../message-id/message-id.ts";
import { load } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { admissionTopology } from "../role-bindings/role-holder.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { readWorkspaceClosed } from "../workspace-closing/workspace-closed-index.ts";
import type { MailboxHost } from "./mailbox.ts";
import { type MailPosition, positionKeys } from "./position-keys.ts";

export type PersonalCursor = { readonly scope: string; readonly at: Instant; readonly sequence: number };

export type PersonalInboxRead = {
  readonly caller: Extract<Caller, { kind: "person" }>;
  /** The host supplies the identity of the workspace that owns this storage. */
  readonly workspace: string;
  readonly topology?: TopologyName;
  readonly segment?: PersonalSegment;
  /** Trusted read time from the workspace. Omit to skip sender listening status. */
  readonly now?: Instant;
  readonly before?: PersonalCursor;
  readonly limit?: number;
};

export type PersonalMail = MailPosition & {
  readonly cursor: PersonalCursor;
  readonly workspace: string;
  readonly topology: TopologyName;
  readonly body: string;
  /** Whether the current holder is listening at the recorded position, independent of the sending generation. */
  readonly currentSenderListening?: boolean;
} & (
    | Omit<InboxEntry, "cursor">
    | (Omit<ReturnEntry, "cursor"> & {
        readonly state: "returned";
        readonly generation?: number;
        readonly taken: boolean;
        readonly reference?: string;
        readonly sentAt: Instant;
      })
  );

export type PersonalInbox = {
  readonly admissionTopology: TopologyName;
  readonly closedAt?: Instant;
  readonly entries: readonly PersonalMail[];
  readonly more: boolean;
  /** Across both segments. 100 means 100 or more. */
  readonly unread: number;
};

/**
 * Read only, even on a refresh or a repeated Older request. The workspace
 * mailbox spans roles and topologies. A cursor identifies a boundary in one
 * filtered list and confers no authority. Each row carries its own boundary
 * because a combined page may show only a prefix of a workspace's answer.
 */
export async function readPersonalInbox(
  host: MailboxHost,
  request: PersonalInboxRead,
): Promise<Result<PersonalInbox, { readonly code: "mailbox_unknown" }>> {
  const { caller, workspace, topology, before, segment } = request;
  const scope = await personalScope(request);
  const limit = Math.min(50, request.limit ?? 50);
  return host.storage.transaction(async (tx) => {
    const admitted = await admissionTopology(tx, caller.id);
    if (
      admitted === undefined ||
      (segment !== undefined && segment !== "open" && segment !== "done") ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      (before !== undefined &&
        (before.scope !== scope ||
          !Number.isSafeInteger(before.at) ||
          !Number.isSafeInteger(before.sequence) ||
          before.sequence < 1))
    )
      return err({ code: "mailbox_unknown" });
    const closed = await readWorkspaceClosed(tx);
    const { rows, unread } = await personalRows(tx, {
      person: caller.id,
      ...(topology === undefined ? {} : { topology }),
      ...(segment === undefined ? {} : { segment }),
      ...(before === undefined ? {} : { before }),
      limit: limit + 1,
    });
    const visibleSenders = new Map<PositionId, number>();
    const entryFor = personalReader(tx, { workspace, scope, caller }, visibleSenders);
    const entries: PersonalMail[] = [];
    for (const row of rows.slice(0, limit)) entries.push(await entryFor(row));
    return ok({
      admissionTopology: admitted,
      ...closed,
      entries: await withListening(tx, entries, visibleSenders, request.now),
      more: rows.length > limit,
      unread,
    });
  });
}

// Only the displayed, authorised positions enter the batch. A missing or
// replaced contact says nothing about the current holder.
async function withListening(
  tx: StorageTransaction,
  entries: readonly PersonalMail[],
  visible: ReadonlyMap<PositionId, number>,
  now: Instant | undefined,
): Promise<readonly PersonalMail[]> {
  if (now === undefined || visible.size === 0) return entries;
  const contacts = await pageContacts(tx, [...visible.keys()]);
  return entries.map((entry) => {
    if (!entry.currentSenderRole || entry.sender.kind !== "position") return entry;
    const id = entry.sender.position;
    const heard = contacts.get(id);
    const generation = visible.get(id);
    if (!heard || heard.generation !== generation) return entry;
    return { ...entry, currentSenderListening: listeningOf({ generation, heard, now }).listening };
  });
}

export type PersonalDeliveryRead = Pick<PersonalInboxRead, "caller" | "workspace"> & { readonly delivery: DeliveryId };
export type PersonalDelivery = Pick<PersonalInbox, "admissionTopology" | "closedAt"> & { readonly entry: PersonalMail };

/** Read a selected copy even after it has moved off the page. Never record receipt. */
export async function readPersonalDelivery(
  host: MailboxHost,
  request: PersonalDeliveryRead,
): Promise<Result<PersonalDelivery, { readonly code: "mailbox_unknown" }>> {
  const { caller, workspace, delivery } = request;
  const scope = await personalScope({ caller, workspace });
  return host.storage.transaction(async (tx) => {
    const admitted = await admissionTopology(tx, caller.id);
    if (admitted === undefined) return err({ code: "mailbox_unknown" });
    const closed = await readWorkspaceClosed(tx);
    const row = await personalRow(tx, { person: caller.id, delivery });
    if (row === undefined) return err({ code: "mailbox_unknown" });
    const entryFor = personalReader(tx, { workspace, scope, caller });
    const entry = await entryFor(row);
    return ok({ admissionTopology: admitted, ...closed, entry });
  });
}

function personalScope({ workspace, caller, topology, segment }: PersonalInboxRead): Promise<string> {
  return sha256Hex(JSON.stringify(["personal", workspace, caller.id, topology, ...(segment ? [segment] : [])]));
}

// Keep the caches within the transaction. Several returns can share one body.
function personalReader(
  tx: StorageTransaction,
  { workspace, scope, caller }: Pick<PersonalInboxRead, "workspace" | "caller"> & { readonly scope: string },
  visibleSenders?: Map<PositionId, number>,
): (row: PersonalRow) => Promise<PersonalMail> {
  const keyFor = positionKeys(tx, caller.id, visibleSenders);
  const bodies = new Map<MessageId, string>();
  return async ({ item, at, sequence, topology }) => {
    const { message } = item.entry;
    let body = bodies.get(message);
    if (body === undefined) {
      body = await readMessageBody(tx, message);
      if (body === undefined) throw new Error("Missing body for personal mail");
      bodies.set(message, body);
    }
    const position =
      item.kind === "incoming"
        ? item.entry.sender.kind === "position"
          ? item.entry.sender.position
          : undefined
        : item.entry.recipient;
    const common = {
      workspace,
      topology,
      body,
      cursor: { scope, at, sequence },
      ...(await keyFor(position, item.kind === "incoming" ? topology : undefined)),
    };
    if (item.kind === "incoming") return { ...item.entry, ...common };
    const { state } = (await load(tx, Delivery, item.entry.delivery)).model;
    if (state.status !== "returned" || state.message !== message) throw new Error("Missing return of personal mail");
    const { returned } = state;
    return {
      ...item.entry,
      ...common,
      state: "returned",
      sentAt: item.sentAt,
      ...(state.reference === undefined ? {} : { reference: state.reference }),
      ...(returned.kind === "position" ? { taken: false } : { generation: returned.generation, taken: returned.taken }),
    };
  };
}
