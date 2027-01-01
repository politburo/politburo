import { Delivery } from "../delivery/delivery.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import type { Caller } from "../identity/identity.ts";
import { type InboxEntry, type PersonalRow, personalRow, personalRows, type ReturnEntry } from "../inbox/inbox.ts";
import { readMessageBody } from "../message-body/message-body.ts";
import type { MessageId } from "../message-id/message-id.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { admissionTopology } from "../role-bindings/role-holder.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey, TopologyName } from "../topology-document/topology-names.ts";
import { readWorkspaceClosed } from "../workspace-closing/workspace-closed-index.ts";
import type { MailboxHost } from "./mailbox.ts";

export type PersonalCursor = { readonly scope: string; readonly at: Instant; readonly sequence: number };

export type PersonalInboxRead = {
  readonly caller: Extract<Caller, { kind: "person" }>;
  /** The host supplies the identity of the workspace that owns this storage. */
  readonly workspace: string;
  readonly topology?: TopologyName;
  readonly before?: PersonalCursor;
  readonly limit?: number;
};

export type PersonalMail = {
  readonly cursor: PersonalCursor;
  readonly workspace: string;
  readonly topology: TopologyName;
  readonly body: string;
} & (
  | (Omit<InboxEntry, "cursor"> & { readonly key?: PositionKey })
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
  const { caller, workspace, topology, before } = request;
  const scope = await personalScope(request);
  const limit = Math.min(50, request.limit ?? 50);
  return host.storage.transaction(async (tx) => {
    const admitted = await admissionTopology(tx, caller.id);
    if (
      admitted === undefined ||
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
      ...(before === undefined ? {} : { before }),
      limit: limit + 1,
    });
    const entryFor = personalReader(tx, { workspace, scope });
    const entries: PersonalMail[] = [];
    for (const row of rows.slice(0, limit)) entries.push(await entryFor(row));
    return ok({ admissionTopology: admitted, ...closed, entries, more: rows.length > limit, unread });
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
    const entryFor = personalReader(tx, { workspace, scope });
    const entry = await entryFor(row);
    return ok({ admissionTopology: admitted, ...closed, entry });
  });
}

function personalScope({ workspace, caller, topology }: PersonalInboxRead): Promise<string> {
  return sha256Hex(JSON.stringify(["personal", workspace, caller.id, topology]));
}

// Keep the caches within the transaction. Several returns can share one body.
function personalReader(
  tx: StorageTransaction,
  { workspace, scope }: { readonly workspace: string; readonly scope: string },
): (row: PersonalRow) => Promise<PersonalMail> {
  const keys = new Map<PositionId, PositionKey>();
  const bodies = new Map<MessageId, string>();
  return async ({ item, at, sequence, topology }) => {
    const { message } = item.entry;
    let body = bodies.get(message);
    if (body === undefined) {
      body = await readMessageBody(tx, message);
      if (body === undefined) throw new Error("Missing body for personal mail");
      bodies.set(message, body);
    }
    const common = { workspace, topology, body, cursor: { scope, at, sequence } };
    if (item.kind === "incoming") {
      const { sender } = item.entry;
      let key: PositionKey | undefined;
      if (sender.kind === "position") {
        key = keys.get(sender.position);
        if (key === undefined) {
          const { state } = (await load(tx, Position, sender.position)).model;
          if (state.status === "absent") throw new Error("Missing sender position");
          key = state.key;
          keys.set(sender.position, key);
        }
      }
      return { ...item.entry, ...common, ...(key === undefined ? {} : { key }) };
    }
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
