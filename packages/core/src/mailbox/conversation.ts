import { Delivery } from "../delivery/delivery.ts";
import { EVENT_COLUMNS, parseEventRow } from "../event-store/event-row.ts";
import { lastEvent } from "../event-store/event-store.ts";
import type { Caller } from "../identity/identity.ts";
import { type InboxEntry, personalCopies, personalOutcomes, type SentEntry } from "../inbox/inbox.ts";
import { Message, type MessageStoredPayload } from "../message/message.ts";
import { readMessageBody } from "../message-body/message-body.ts";
import { type MessageId, messageId } from "../message-id/message-id.ts";
import { parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { admissionTopology } from "../role-bindings/role-holder.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { readWorkspaceClosed } from "../workspace-closing/workspace-closed-index.ts";
import type { MailboxHost } from "./mailbox.ts";
import { type MailPosition, positionKeys } from "./position-keys.ts";

/** Inclusive log boundaries for the next page. Zero means that side is exhausted. */
export type ConversationCursor = { readonly scope: string; readonly incoming: number; readonly outgoing: number };
export type ConversationRead = {
  readonly caller: Extract<Caller, { kind: "person" }>;
  readonly workspace: string;
  readonly topology?: TopologyName;
  readonly position?: PositionId;
  /** A team path belongs to exactly one topology. */
  readonly team?: { readonly path: TeamPath; readonly descendants: boolean };
  readonly before?: ConversationCursor;
  readonly limit?: number;
};

type Common = {
  readonly message: MessageId;
  readonly topology: TopologyName;
  readonly sequence: number;
  readonly createdAt: Instant;
};
type Incoming = Common &
  Omit<InboxEntry, "cursor"> & { readonly direction: "incoming"; readonly otherRecipients: number };
type Outgoing = Common & { readonly direction: "outgoing"; readonly payload: MessageStoredPayload };
type Candidate = Incoming | Outgoing;
type Outcome = SentEntry & {
  readonly key?: PositionKey;
  readonly taken?: boolean;
  readonly returnedGeneration?: number;
};
export type ConversationEntry = MailPosition & { readonly body: string } & (
    | Incoming
    | (Omit<Outgoing, "payload"> &
        Pick<MessageStoredPayload, "to" | "kind" | "sender" | "reference"> & {
          readonly deliveries: readonly Outcome[];
        })
  );
export type Conversation = {
  readonly admissionTopology: TopologyName;
  readonly closedAt?: Instant;
  readonly entries: readonly ConversationEntry[];
  /** Time of the last candidate examined, excluding rows buffered for Older. */
  readonly searchedThrough?: Instant;
  readonly older?: ConversationCursor;
};

const BATCH = 100;
const MAX_BATCHES = 5;
const MAX_PAGE = 50;

// Keep the predicate identical to step 33. Changing a JSON path requires a
// migration and a read of each released version through the new index.
export const PERSON_SENDS: string = `SELECT ${EVENT_COLUMNS} FROM events
 WHERE type='MessageStored' AND json_extract(payload,'$.sender.kind')='person'
 AND json_extract(payload,'$.sender.person')=? AND sequence<=?
 ORDER BY sequence DESC LIMIT ?`;

async function outgoingRows(
  tx: StorageTransaction,
  read: { readonly person: string; readonly through: number },
): Promise<Outgoing[]> {
  const rows = await tx.query(PERSON_SENDS, [read.person, read.through, BATCH]);
  return rows.map((row) => {
    const event = parseEvent(Message, parseEventRow(row));
    const { payload, sequence, occurredAt } = event;
    const id = messageId(event.stream.id);
    if (
      !id.ok ||
      event.stream.kind !== Message.streamKind ||
      payload.sender.kind !== "person" ||
      payload.sender.person !== read.person
    )
      throw new Error("Inconsistent personal send");
    const topology = payload.stamp === undefined ? payload.deliveries[0]?.stamp.topology : payload.stamp.topology;
    if (topology === undefined) throw new Error("Missing send topology");
    return { direction: "outgoing", payload, message: id.value, topology, sequence, createdAt: occurredAt };
  });
}

async function incomingRows(
  tx: StorageTransaction,
  read: { readonly person: string; readonly through: number },
): Promise<Incoming[]> {
  const rows = await personalCopies(tx, { ...read, limit: BATCH });
  return rows.map(({ entry, topology, otherRecipients }) => {
    const { cursor, ...copy } = entry;
    return {
      ...copy,
      sequence: cursor,
      direction: "incoming",
      topology,
      otherRecipients,
    };
  });
}

function peers(entry: Candidate): PositionId[] {
  if (entry.direction === "incoming") return entry.sender.kind === "position" ? [entry.sender.position] : [];
  return entry.payload.deliveries.flatMap(({ recipient }) => (recipient.kind === "person" ? [] : [recipient.position]));
}

// A position keeps its team for life. Seek the first event, including for
// retired positions no longer in the list. Do not load contact or session
// history for every candidate in a sparse page.
function teamFilter(tx: StorageTransaction, topology: TopologyName, team: NonNullable<ConversationRead["team"]>) {
  const known = new Map<string, boolean>();
  return async (incoming: Incoming[], outgoing: Outgoing[]) => {
    const missing = new Set<PositionId>();
    for (const row of [...incoming, ...outgoing]) {
      if (row.topology !== topology) continue;
      for (const id of peers(row)) if (!known.has(id)) missing.add(id);
    }
    if (missing.size) {
      const rows = await tx.query(
        `SELECT ${EVENT_COLUMNS} FROM events WHERE stream_kind='position'
         AND stream_id IN (SELECT value FROM json_each(?)) AND stream_version=1`,
        [JSON.stringify([...missing])],
      );
      for (const row of rows) {
        const event = parseEvent(Position, parseEventRow(row));
        if (event.type !== "PositionCreated" || event.payload.topology !== topology)
          throw new Error("Inconsistent conversation position");
        const path = event.payload.team;
        known.set(event.stream.id, path === team.path || (team.descendants && path.startsWith(`${team.path}/`)));
      }
      if (rows.length !== missing.size) throw new Error("Missing conversation position");
    }
    return (row: Candidate) => row.topology === topology && peers(row).some((id) => known.get(id));
  };
}

async function display(
  tx: StorageTransaction,
  entry: Candidate,
  keyFor: ReturnType<typeof positionKeys>,
): Promise<ConversationEntry> {
  const body = await readMessageBody(tx, entry.message);
  if (body === undefined) throw new Error("Missing conversation body");
  if (entry.direction === "incoming")
    return {
      ...entry,
      body,
      ...(await keyFor(entry.sender.kind === "position" ? entry.sender.position : undefined, entry.topology)),
    };
  const { payload, ...common } = entry;
  const { sender, to, kind, reference } = payload;
  const deliveries: Outcome[] = [];
  if (sender.kind !== "person") throw new Error("Missing personal sender");
  const outcomes = await personalOutcomes(tx, {
    person: sender.person,
    message: entry.message,
    deliveries: payload.deliveries.map((item) => item.delivery),
  });
  for (const { delivery } of payload.deliveries) {
    const copy = outcomes.get(delivery);
    if (!copy) throw new Error("Missing delivery of a personal send");
    const name = await keyFor(copy.recipient.kind === "person" ? undefined : copy.recipient.position);
    if (copy.state !== "returned") {
      deliveries.push({ ...copy, ...name });
      continue;
    }
    // The inbox owns the state and reason. The return event alone says
    // whether a generation took the copy before it went back.
    const last = await lastEvent(tx, Delivery.stream(delivery));
    const event = last === undefined ? undefined : parseEvent(Delivery, last);
    if (event?.type !== "DeliveryReturned" || event.payload.message !== entry.message)
      throw new Error("Missing personal return");
    const returned = event.payload.recipient;
    deliveries.push({
      ...copy,
      ...name,
      ...(returned.kind === "position"
        ? { taken: false }
        : { taken: returned.taken, returnedGeneration: returned.generation }),
    });
  }
  return {
    ...common,
    body,
    sender,
    ...(await keyFor(to.kind === "position" || to.kind === "session" ? to.position : undefined)),
    to,
    kind,
    ...(reference === undefined ? {} : { reference }),
    deliveries,
  };
}

function valid(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

/**
 * Read With me in one workspace. A send and its copies commit together, so
 * no other send falls between their log positions. Merge newest first and
 * reverse only the displayed page. A buffered row stays at its own boundary.
 */
export async function readConversation(
  host: MailboxHost,
  request: ConversationRead,
): Promise<Result<Conversation, { readonly code: "mailbox_unknown" }>> {
  const { caller, workspace, topology, position, team, before } = request;
  if (team && (!topology || position !== undefined)) return err({ code: "mailbox_unknown" });
  const scope = await sha256Hex(
    JSON.stringify([
      "conversation",
      workspace,
      caller.id,
      topology,
      position,
      ...(team ? [team.path, team.descendants] : []),
    ]),
  );
  const limit = Math.min(request.limit ?? MAX_PAGE, MAX_PAGE);
  return host.storage.transaction(async (tx) => {
    const admitted = await admissionTopology(tx, caller.id);
    if (
      admitted === undefined ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      (before !== undefined && (before.scope !== scope || !valid(before.incoming) || !valid(before.outgoing)))
    )
      return err({ code: "mailbox_unknown" });
    const closed = await readWorkspaceClosed(tx);
    const keyFor = positionKeys(tx, caller.id);
    const filter = team && topology ? teamFilter(tx, topology, team) : undefined;
    const inScope = (row: Candidate) =>
      (topology === undefined || row.topology === topology) &&
      (position === undefined || peers(row).includes(position));
    const entries: ConversationEntry[] = [];
    let searchedThrough: Instant | undefined;
    let incoming = before?.incoming ?? Number.MAX_SAFE_INTEGER;
    let outgoing = before?.outgoing ?? Number.MAX_SAFE_INTEGER;
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const received = await incomingRows(tx, { person: caller.id, through: incoming });
      const sent = await outgoingRows(tx, { person: caller.id, through: outgoing });
      const matches = filter ? await filter(received, sent) : inScope;
      // Stop as soon as the next row on either side is unknown. Never
      // advance the other side past a row we have not examined.
      let i = 0;
      let j = 0;
      while (entries.length < limit) {
        const a = received[i];
        const b = sent[j];
        if ((!a && !b) || i === BATCH || j === BATCH) break;
        const item = a && (!b || a.sequence > b.sequence) ? a : b;
        if (!item) throw new Error("Missing conversation candidate");
        searchedThrough = item.createdAt;
        if (item.direction === "incoming") i++;
        else j++;
        if (matches(item)) entries.push(await display(tx, item, keyFor));
      }
      incoming = next(received, i);
      outgoing = next(sent, j);
      if (entries.length > 0 || (!incoming && !outgoing)) break;
    }
    return ok({
      admissionTopology: admitted,
      ...closed,
      entries: entries.reverse(),
      ...(searchedThrough === undefined ? {} : { searchedThrough }),
      ...(incoming || outgoing ? { older: { scope, incoming, outgoing } } : {}),
    });
  });
}

function next(rows: readonly Candidate[], consumed: number): number {
  const buffered = rows[consumed];
  if (buffered) return buffered.sequence;
  const last = rows.at(-1);
  return last && rows.length === BATCH ? last.sequence - 1 : 0;
}
