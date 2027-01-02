import { z } from "zod";
import {
  type AuthoritySource,
  type AuthorityStamp,
  authoriseSend,
  grantedByPath,
  grantKindFor,
  type PositionParty,
  type Recipient,
  type Send,
  type Sender,
  type SendNotAuthorised,
  storedAuthorityStamp,
  storedOwnerStamp,
  supervises,
} from "../authority/authority.ts";
import { type DeliveryId, deliveryId } from "../delivery-id/delivery-id.ts";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import { PERSON_SENT_WITH, type PersonSentWith } from "../identity/identity.ts";
import { MESSAGE_BODY_MAX_BYTES, type MessageBodyError, measureBody } from "../message-body/message-body.ts";
import type { MessageId } from "../message-id/message-id.ts";
import { type MessageKind, storedMessageKind } from "../message-kind/message-kind.ts";
import {
  type Addressee,
  type DeliveryRecipient,
  type MessageSender,
  type RecordedAddressee,
  storedAddressee,
  storedAddresseeV2,
  storedDeliveryRecipient,
  storedDeliveryRecipientV2,
  storedMessageRecipient,
  storedMessageSender,
  storedPositionId,
  storedPositionOrSession,
  storedSessionRecipient,
} from "../message-party/message-party.ts";
import { isMessageReference, storedMessageReference } from "../message-reference/message-reference.ts";
import type { EventBody } from "../model/model.ts";
import type { Position } from "../position/position.ts";
import type { SessionPositionRetired } from "../position/session-token.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { type RoleBindings, storedPersonRole, storedPersonRoleWithAdmin } from "../role-bindings/role-bindings.ts";
import type { CountedRecipient, SendCounts } from "../send-counts/send-counts.ts";
import {
  type Directing,
  judgeSend,
  limitsFor,
  type RecipientCounts,
  type SendLimitReached,
  type SendLimits,
} from "../send-limit/send-limit.ts";
import { addDuration, type Duration, type Instant, storedInstant } from "../time/time.ts";
import type { Topology, TopologyAppliedV7Payload } from "../topology/topology.ts";
import { storedGroupKey, storedTeamPath } from "../topology-document/topology-document.ts";
import type { GroupKey, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { GRANT_KINDS } from "../topology-document/topology-roles.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { type MulticastAddress, type SelectedSession, selectedSessions } from "./expansion.ts";
import {
  type MessageStoredV2,
  type MessageStoredV3Payload,
  upcastMessageStoredV1,
  upcastMessageStoredV2,
  upcastMessageStoredV3,
} from "./message-upcasters.ts";
import { checkPeople, people } from "./people.ts";

// One message, in a stream of its own whose id is the message's id. The
// message decides the send: the authority check, from the state of the
// topology, the positions and the role bindings the send names, and who it
// reaches. It records the stamp the check gave, the size of the body and a
// new id for each delivery; a policy then has each delivery create itself.
// The body is kept outside the log, written by the send's handler in the same
// transaction.

/** One delivery a send makes: its id, and the recipient whose mailbox it is in. */
export type DeliveryEntry = { readonly delivery: DeliveryId; readonly recipient: DeliveryRecipient };

type Multicast = {
  readonly stamp?: never;
  readonly collectBy?: never;
  readonly to:
    | { readonly kind: "team"; readonly team: TeamPath }
    | { readonly kind: "group"; readonly group: GroupKey }
    | { readonly kind: "selection" };
  /** The sessions chosen at send time, in position id order, each with its own authority. */
  readonly deliveries: readonly {
    readonly delivery: DeliveryId;
    readonly recipient: Extract<DeliveryRecipient, { kind: "session" }>;
    readonly stamp: AuthorityStamp;
  }[];
};

// Only a person's message may say how it was sent, since a session always
// sends with its own token. The reader refuses the mark on a session's
// message; the type does not say so, since the compiler does not narrow a
// payload by its sender's kind, nested in `sender`, so the upcasters and the
// fold could not build a payload typed by its sender.
type SentBy = { readonly sentWith?: PersonSentWith };

export type MessageStoredPayload = (
  | (MessageStoredV3Payload & { readonly collectBy?: never })
  | (MessageStoredV3Payload & {
      readonly to: Extract<RecordedAddressee, { kind: "position" | "session" }>;
      readonly collectBy?: Instant;
    })
  | (Omit<MessageStoredV3Payload, "stamp" | "to" | "deliveries"> & Multicast)
) &
  SentBy;

type MessageStoredV3 = NewEvent<"MessageStored", 3, MessageStoredV3Payload>;
type MessageStoredV4 = NewEvent<"MessageStored", 4, MessageStoredPayload>;

/**
 * Asserted by the control plane: storing a message is its own decision about
 * its own records, and the sender is named in the payload. It claims only
 * that the message is stored, not that anyone has it. Version 3 also admits
 * admins and records which roles a send to all people counted. Version 4
 * adds multicast, a collection time for position or single-session mail and,
 * for a person's message, how the host verified them.
 */
export type MessageStored = MessageStoredV2 | MessageStoredV3 | MessageStoredV4;
export type MessageEvent = MessageStored;

const storedDeliveryId = z.string().transform((input, context) => {
  const made = deliveryId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const storedFields = {
  sender: storedMessageSender,
  kind: storedMessageKind,
  stamp: storedOwnerStamp,
  bodyBytes: z.int().min(0).max(MESSAGE_BODY_MAX_BYTES),
  reference: storedMessageReference.exactOptional(),
};

const messageV2 = z.strictObject({
  type: z.literal("MessageStored"),
  v: z.literal(2),
  payload: z.strictObject({
    ...storedFields,
    to: storedAddresseeV2,
    deliveries: z.array(z.strictObject({ delivery: storedDeliveryId, recipient: storedDeliveryRecipientV2 })).min(1),
  }),
});

const singleStamp = z.strictObject({
  ...storedFields,
  stamp: storedAuthorityStamp,
  to: storedAddressee,
  deliveries: z.array(z.strictObject({ delivery: storedDeliveryId, recipient: storedDeliveryRecipient })).min(1),
});

const messageStoredV3 = z.strictObject({
  type: z.literal("MessageStored"),
  v: z.literal(3),
  payload: singleStamp,
});

const multicast = singleStamp.omit({ stamp: true }).extend({
  to: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("team"), team: storedTeamPath }),
    z.strictObject({ kind: z.literal("group"), group: storedGroupKey }),
    z.strictObject({ kind: z.literal("selection") }),
  ]),
  deliveries: z
    .array(
      z.strictObject({
        delivery: storedDeliveryId,
        recipient: storedSessionRecipient,
        stamp: storedAuthorityStamp,
      }),
    )
    .min(1)
    .max(30)
    .refine(
      (entries) => entries.every(({ stamp }) => stamp.topology === entries[0]?.stamp.topology),
      "every delivery must belong to the same topology",
    )
    .refine(
      (entries) => new Set(entries.map(({ delivery }) => delivery)).size === entries.length,
      "duplicate delivery id",
    )
    .refine(
      (entries) =>
        entries.every(({ recipient }, index) => {
          const previous = entries[index - 1];
          return previous === undefined || previous.recipient.position < recipient.position;
        }),
      "position ids must be strictly increasing",
    ),
});

// Zod discriminates on a direct key. Lift the address kind for dispatch
// only, keeping every field for the strict schema of that address. This
// gives a bad delivery its path in the original payload.
const peopleKinds = z.enum(["person_role", "people"]);
const singlePositionKinds = z.enum(["position", "session"]);
const multicastKinds = z.enum(["team", "group", "selection"]);
const addressKind = z.enum([...peopleKinds.options, ...singlePositionKinds.options, ...multicastKinds.options]);
const storedPersonSentWith = z.enum(PERSON_SENT_WITH);
// One branch for each kind of address, with the fields that the kind of
// sender, lifted beside it, may add: a session's strict payload refuses
// `sentWith`.
function byAddress<const S extends "position" | "person">(
  sender: S,
  sent: S extends "person" ? { sentWith: z.ZodExactOptional<typeof storedPersonSentWith> } : Record<never, never>,
) {
  return z.discriminatedUnion("kind", [
    z.strictObject({ sender: z.literal(sender), kind: peopleKinds, payload: singleStamp.extend(sent) }),
    z.strictObject({
      sender: z.literal(sender),
      kind: singlePositionKinds,
      payload: singleStamp.extend({
        ...sent,
        to: storedPositionOrSession,
        collectBy: storedInstant.exactOptional(),
      }),
    }),
    z.strictObject({ sender: z.literal(sender), kind: multicastKinds, payload: multicast.extend(sent) }),
  ]);
}
const messageStoredV4 = z
  .strictObject({
    type: z.literal("MessageStored"),
    v: z.literal(4),
    payload: z.looseObject({
      sender: z.looseObject({ kind: z.enum(["position", "person"]) }),
      to: z.looseObject({ kind: addressKind }),
    }),
  })
  .transform(({ payload }): { sender: string; kind: string; payload: unknown } => ({
    sender: payload.sender.kind,
    kind: payload.to.kind,
    payload,
  }))
  .pipe(
    z.discriminatedUnion("sender", [
      byAddress("position", {}),
      byAddress("person", { sentWith: storedPersonSentWith.exactOptional() }),
    ]),
  )
  .transform(({ payload }) => ({ type: "MessageStored" as const, v: 4 as const, payload }));

const messageEvents = z.discriminatedUnion("type", [
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("MessageStored"),
        v: z.literal(1),
        payload: z.strictObject({
          ...storedFields,
          // What version 1 could address: no session, which only version 2 names.
          to: z.discriminatedUnion("kind", [
            z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
            z.strictObject({ kind: z.literal("person_role"), role: storedPersonRole }),
          ]),
          deliveries: z.array(z.strictObject({ delivery: storedDeliveryId, recipient: storedMessageRecipient })).min(1),
        }),
      })
      .transform((body) => ({
        type: body.type,
        v: 4 as const,
        payload: upcastMessageStoredV3(upcastMessageStoredV2(upcastMessageStoredV1(body.payload))),
      })),
    messageV2.transform((body) => ({
      type: body.type,
      v: 4 as const,
      payload: upcastMessageStoredV3(upcastMessageStoredV2(body.payload)),
    })),
    messageStoredV3.transform((body) => ({
      type: body.type,
      v: 4 as const,
      payload: upcastMessageStoredV3(body.payload),
    })),
    messageStoredV4,
  ]),
]);

/** Each status carries only what exists in it: a message not stored has no sender. */
export type MessageState = { readonly status: "absent" } | ({ readonly status: "stored" } & MessageStoredPayload);

export type SendError =
  | SendNotAuthorised
  | { readonly code: "message_selection_invalid" }
  | { readonly code: "message_selection_stale"; readonly stale: readonly SelectedSession[] }
  | { readonly code: "message_too_many_recipients"; readonly selected: number; readonly maximum: number }
  | { readonly code: "send_request_changed" }
  /** The sending position was never created, or is not a position of the topology the send names. */
  | { readonly code: "message_sender_unknown" }
  /** The generation the sender's session token proved is not the position's current binding: a later session holds it. */
  | { readonly code: "message_sender_not_current" }
  /** The sending position is retired, so no session works as it: the session stops. */
  | SessionPositionRetired
  /**
   * The position addressed was never created or is not a position of the
   * topology the send names, alike, or no one holds the person role
   * addressed.
   */
  | { readonly code: "message_recipient_unknown" }
  | { readonly code: "client_too_old_for_group" }
  /** The position addressed is a position of the topology the send names that an apply retired: nothing is delivered to it again. */
  | { readonly code: "message_recipient_retired" }
  /**
   * The session addressed does not hold its position: a later session does,
   * the position has none, or the generation was never bound. It names no
   * current generation, so a sender learns no more of the position's
   * bindings than that this one is not current; to reach whoever holds it,
   * send to the position.
   */
  | { readonly code: "message_recipient_session_not_current" }
  /**
   * A position of the send is draining, and the send is not one a drain
   * allows: a draining position's session sends only an inform, and only to
   * a supervisor of its position, and only a supervisor sends to a draining
   * position. A supervisor is a party that may direct the position at the
   * version it last held: a position holding a `direct` grant that reaches
   * it there, or an owner or admin. One sending to a draining position that is not
   * draining itself must hold, at the topology's current version too, both such a grant and the grant the
   * message's kind needs, reaching the position's last team path and role as
   * if they still stood, since a grant taken away is gone at once.
   */
  | { readonly code: "position_draining" }
  | MessageBodyError
  /** The reference is not a URI, or is longer than 2,048 characters. */
  | { readonly code: "message_reference_invalid" }
  /** A session's send would pass one of the limits on sending; see {@link SendLimitReached}. */
  | SendLimitReached;

/**
 * A refusal as the message decides and stores it: the error, with the sender
 * it was judged for. The sender is not secret, and lets a retry of the
 * command be checked against the sender it carries, as a message stored is
 * through its event's sender, so a refusal judged for one party is never
 * given to another.
 */
export type SendRefusal = SendError & { readonly sender: MessageSender };

/**
 * The refusal at a limit, as stored: a strict object per limit, read as one
 * code, since every limit is refused as `send_limit_reached`.
 */
function storedSendLimitReached() {
  const base = { code: z.literal("send_limit_reached"), bound: z.int().min(1), sender: storedMessageSender };
  const recipient = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("position"), position: storedPositionId }),
    z.strictObject({ kind: z.literal("person_role"), role: storedPersonRoleWithAdmin }),
  ]);
  return z.discriminatedUnion("limit", [
    z.strictObject({ ...base, limit: z.literal("mail_not_taken"), recipient }),
    z.strictObject({ ...base, limit: z.literal("pair_per_hour"), recipient, nextAt: storedInstant }),
    z.strictObject({
      ...base,
      limit: z.literal("pair_per_day"),
      recipient,
      nextAt: storedInstant,
      directivePasses: z.literal(true).exactOptional(),
    }),
    z.strictObject({
      ...base,
      limit: z.enum(["sender_per_minute", "sender_per_hour", "sender_per_day"]),
      nextAt: storedInstant,
    }),
  ]);
}

export const sendRefusal: z.ZodType<SendRefusal> = z.discriminatedUnion("code", [
  z.strictObject({
    code: z.literal("send_not_authorised"),
    grantKind: z.enum(GRANT_KINDS),
    sender: storedMessageSender,
  }),
  z.strictObject({ code: z.literal("message_selection_invalid"), sender: storedMessageSender }),
  z.strictObject({
    code: z.literal("message_selection_stale"),
    sender: storedMessageSender,
    stale: z
      .array(z.strictObject({ position: storedPositionId, generation: z.int().min(1) }))
      .min(1)
      .max(30),
  }),
  z.strictObject({
    code: z.literal("message_too_many_recipients"),
    sender: storedMessageSender,
    selected: z.int().min(1),
    maximum: z.int().min(1).max(30),
  }),
  z.strictObject({ code: z.literal("send_request_changed"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_sender_unknown"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_sender_not_current"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("session_position_retired"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("client_too_old_for_group"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_recipient_unknown"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_recipient_retired"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_recipient_session_not_current"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("position_draining"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_body_empty"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_body_too_large"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_body_invalid"), sender: storedMessageSender }),
  z.strictObject({ code: z.literal("message_reference_invalid"), sender: storedMessageSender }),
  storedSendLimitReached(),
]);

/**
 * Send a message of `kind` from `sender` to `to`, in `topology`. A position
 * sender carries the generation its session token proved; a person sender is
 * the person the host identified. The body is text of at most
 * {@link MESSAGE_BODY_MAX_BYTES} bytes of UTF-8; the reference, when given,
 * an opaque URI. The command names the topology so the handler can declare
 * the streams it reads before anything is loaded; every party must be of it.
 * The command id is the dedupe key.
 */
export type SendMessage = Command & {
  /** Validated whole minutes on a single position or session, in milliseconds. */
  readonly collectWithin?: Duration;
  readonly readsSessions?: boolean;
  /** Only the verified identity of a person supplies this. */
  readonly sentWith?: PersonSentWith;
  readonly topology: TopologyName;
  readonly sender: MessageSender;
  readonly to: Addressee | { readonly kind: "people" } | MulticastAddress;
  readonly kind: MessageKind;
  readonly body: string;
  readonly reference?: string;
};

/** The command as handled: with the id of the message to store, which names its stream before anything is loaded. */
export type SendMessageAs = SendMessage & { readonly message: MessageId };

/**
 * What a send reads besides the message: the topology it names, its role
 * bindings when a person is a party, and each position the send names, by
 * id. Each loaded in the send's transaction from the streams
 * {@link Message.reads} declares.
 */
export type SendReading = {
  readonly topology: Topology;
  readonly bindings?: RoleBindings;
  readonly positions: ReadonlyMap<PositionId, Position>;
  /**
   * For a position's send, what the index counts for each recipient
   * {@link Message.counted} names, read in the send's transaction; a
   * person's send reads none, since a person's sends are not limited.
   */
  readonly counts?: SendCounts;
};

type Decision = Result<readonly MessageStoredV4[], SendRefusal>;

export class Message {
  static readonly streamKind: string = "message";
  /** Check the sender before discovering team or group members, and again in the decision. */
  static admitsSender(command: SendMessageAs, reading: SendReading): boolean {
    return senderParty(command, reading).ok;
  }
  static readonly events: z.ZodType<EventBody<MessageStoredV4>> = messageEvents;

  readonly state: MessageState;

  private constructor(state: MessageState) {
    this.state = state;
  }

  static stream(id: MessageId): StreamRef {
    return { kind: Message.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<MessageEvent>[]): Message {
    return events.reduce((message, event) => message.#evolve(event), new Message({ status: "absent" }));
  }

  /** The positions a send names, as sender or recipient, each once. */
  static positionsNamed(command: SendMessage): readonly PositionId[] {
    const named = [command.sender, command.to].flatMap((party) =>
      party.kind === "position" || party.kind === "session" ? [party.position] : [],
    );
    if (command.to.kind === "selection") named.push(...command.to.sessions.map(({ position }) => position));
    return [...new Set(named)];
  }

  /**
   * The recipients whose counts a send reads, each as it addresses them, a
   * session under its position; none for a person's send, which is not
   * limited and counts towards no bound.
   */
  static counted(
    command: SendMessage,
    bindings?: RoleBindings,
    positions?: ReadonlyMap<PositionId, Position>,
  ): readonly CountedRecipient[] {
    if (command.sender.kind === "person") return [];
    const { to } = command;
    switch (to.kind) {
      case "group":
      case "team":
      case "selection": {
        if (!positions) throw new Error("Counting multicast requires the loaded positions");
        const sessions = selectedSessions(to, command.sender, positions);
        // A set over the cap cannot reach the rate judge.
        return sessions.length > 30 ? [] : sessions.map(({ position }) => ({ kind: "position", position }));
      }
      case "position":
      case "session":
        return [{ kind: "position", position: to.position }];
      case "people": {
        if (!bindings) throw new Error("Counting people requires role bindings");
        return people(bindings)?.to.roles.map((role) => ({ kind: "person_role", role })) ?? [];
      }
      case "person_role":
        return [{ kind: "person_role", role: to.role }];
      default:
        return unreachable(to);
    }
  }

  /** Whether a person is a party to a send, so its topology's role bindings are read. */
  static namesPerson(command: SendMessage): boolean {
    return command.sender.kind === "person" || command.to.kind === "person_role" || command.to.kind === "people";
  }

  /**
   * Store this message, sent as the command says, when the authority check
   * allows it. The sender is judged first: a position that is not of the
   * topology named, or whose session is not the current one, and a person
   * who holds no role in it, learn nothing of its positions. Then the
   * recipient, a position of another topology refused like one never
   * created; then, where a position of the send drains, what a drain allows
   * (see {@link judgedSend}); then the check; then, for a session addressed,
   * whether it holds its position, after the check so a sender the check
   * refuses learns nothing of the position's bindings; then the body and the
   * reference; then, for a position's send, the limits on sending, last, so
   * a send refused for anything else is told that and not a limit, and a
   * session at a limit learns nothing it could not learn otherwise. A
   * refused send stores nothing, and so counts towards no bound.
   *
   * Takes a new id from the context for each delivery, recorded in the
   * event, so the policy that creates them reads them from it.
   */
  send(command: SendMessageAs, reading: SendReading, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        break;
      case "stored":
        // The id came from the call context, which gives a new one every call.
        throw new Error(`Message ${command.message} is already stored: the call context gave an id already in use`);
      default:
        return unreachable(this.state);
    }
    // Copied field by field: the event's schema is strict, and a key the
    // caller's object happened to carry would make the stream unloadable.
    const sender = copySender(command.sender);
    const refuse = (error: SendError): Decision => err({ ...error, sender });

    const from = senderParty(command, reading);
    if (!from.ok) return refuse(from.error);
    const addressed =
      command.to.kind === "team" || command.to.kind === "group" || command.to.kind === "selection"
        ? addressSessions(command, command.to, reading, from.value)
        : addressSingle(command, reading, from.value);
    if (!addressed.ok) return refuse(addressed.error);
    const bodyBytes = measureBody(command.body);
    if (!bodyBytes.ok) return refuse(bodyBytes.error);
    const { reference } = command;
    if (reference !== undefined && !isMessageReference(reference)) {
      return refuse({ code: "message_reference_invalid" });
    }
    const limited = judgedLimits(command, { reading, addressed: addressed.value, from: from.value, now: context.now });
    if (!limited.ok) return refuse(limited.error);

    const payload = {
      ...addressed.value.record(context),
      ...(command.collectWithin === undefined ? {} : { collectBy: addDuration(context.now, command.collectWithin) }),
      sender,
      ...(sender.kind === "person" && command.sentWith !== undefined ? { sentWith: command.sentWith } : {}),
      kind: command.kind,
      bodyBytes: bodyBytes.value,
      ...(reference === undefined ? {} : { reference }),
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = messageStoredV4.safeParse({ type: "MessageStored", v: 4, payload });
    if (!readBack.success) {
      throw new Error(`SendMessage decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    if (readBack.data.payload.to.kind === "people" || readBack.data.payload.to.kind === "person_role") {
      checkPeople(loadedBindings(reading), readBack.data.payload.to, readBack.data.payload.deliveries);
    }
    return ok([
      {
        ...readBack.data,
        stream: Message.stream(command.message),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
      },
    ]);
  }

  // Never refuses an event: the decision above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<MessageEvent>): Message {
    switch (event.type) {
      case "MessageStored":
        if (this.state.status !== "absent") {
          throw new Error(
            `MessageStored cannot follow a message that is ${this.state.status}, in message/${event.stream.id} at stream version ${event.streamVersion}`,
          );
        }
        return new Message({ status: "stored", ...event.payload });
      default:
        return unreachable(event.type);
    }
  }
}

type Addressed = {
  readonly record: (context: CallContext) => Multicast | Pick<MessageStoredV3Payload, "stamp" | "to" | "deliveries">;
  readonly directing: (position: PositionId) => Directing;
  readonly mayDirect: boolean;
};

type AddressRequest = Pick<SendMessage, "topology" | "sender" | "to" | "kind" | "readsSessions">;

/** Preview only the address. The real send checks it again in its own transaction. */
export function personActions(
  reading: SendReading,
  person: string,
  topology: TopologyName,
  to: Extract<Addressee, { kind: "position" | "session" }>,
): readonly MessageKind[] {
  const kinds: MessageKind[] = ["inform", "direct"];
  return kinds.filter((kind) => {
    const request: AddressRequest = { topology, sender: { kind: "person", person }, to, kind, readsSessions: true };
    const from = senderParty(request, reading);
    return from.ok && addressSingle(request, reading, from.value).ok;
  });
}

function addressSingle(
  command: AddressRequest,
  reading: SendReading,
  from: Side<Sender>,
): Result<Addressed, SendError> {
  const to = recipientParty(command, reading);
  if (!to.ok) return err(to.error);
  const judged = judgedSend(reading.topology, { sender: from, recipient: to.value.side, kind: command.kind });
  if (!judged.ok) return err(judged.error);
  const authorised = authoriseSend(judged.value.source, judged.value.send);
  if (!authorised.ok) return err(authorised.error);
  // Both roles give the same stamp today. Removing this second check cannot fail a test
  // until their grants differ. Add that test with the first difference in grants.
  const address = to.value.address;
  if (address.kind === "people" && address.roles.length === 2) {
    const admin = judgedSend(reading.topology, {
      sender: from,
      recipient: { kind: "holding", party: { kind: "person_role", topology: command.topology, role: "admin" } },
      kind: command.kind,
    });
    if (!admin.ok) return err(admin.error);
    const allowed = authoriseSend(admin.value.source, admin.value.send);
    if (!allowed.ok) return err(allowed.error);
  }
  const { to: addressed } = command;
  // Only an authorised sender learns that the position belongs to a group.
  if (!command.readsSessions && (addressed.kind === "position" || addressed.kind === "session")) {
    const { state } = loadedPosition(reading, addressed.position);
    if (state.status !== "absent" && state.origin.kind === "join") return err({ code: "client_too_old_for_group" });
  }
  if (addressed.kind === "session" && !loadedPosition(reading, addressed.position).admits(addressed.generation)) {
    return err({ code: "message_recipient_session_not_current" });
  }

  return ok({
    record: (context) => ({
      to: to.value.address,
      stamp: authorised.value,
      deliveries: to.value.recipients.map((recipient) => ({ delivery: newDeliveryId(context), recipient })),
    }),
    directing: () => directingOf(judged.value),
    mayDirect: true,
  });
}

function recordedAddress(to: MulticastAddress): Multicast["to"] {
  switch (to.kind) {
    case "team":
      return { kind: "team", team: to.team };
    case "group":
      return { kind: "group", group: to.group };
    case "selection":
      return { kind: "selection" };
    default:
      return unreachable(to);
  }
}

/** Check every grant before reporting stale bindings or the number selected. */
function addressSessions(
  command: SendMessageAs,
  to: MulticastAddress,
  reading: SendReading,
  from: Side<Sender>,
): Result<Addressed, SendError> {
  const { sender, kind } = command;
  const sessions = selectedSessions(to, sender, reading.positions);
  if (
    to.kind === "selection" &&
    (sessions.length === 0 ||
      sessions.length > 30 ||
      sessions.some(
        ({ position, generation }, i) =>
          sessions[i - 1]?.position === position ||
          (sender.kind === "position" && sender.position === position && sender.generation === generation),
      ))
  )
    return err({ code: "message_selection_invalid" });
  if (!command.readsSessions) return err({ code: "client_too_old_for_group" });
  if (!sessions.length) return err({ code: "message_recipient_unknown" });
  const stale: SelectedSession[] = [];
  const entries: Omit<Multicast["deliveries"][number], "delivery">[] = [];
  const directions = new Map<PositionId, Directing>();
  let mayDirect = from.kind !== "draining";
  for (const { position, generation } of sessions) {
    const model = loadedPosition(reading, position);
    const recipient = positionParty(model, command.topology);
    if (recipient.kind === "unknown") return err({ code: "message_recipient_unknown" });
    if (recipient.kind === "retired") return err({ code: "message_recipient_retired" });
    if (recipient.kind === "draining") return err({ code: "position_draining" });
    const judged = judgedSend(reading.topology, { sender: from, recipient, kind });
    if (!judged.ok) return err(judged.error);
    const { source, send } = judged.value;
    const authorised = authoriseSend(source, send);
    if (!authorised.ok) return err(authorised.error);
    if (!model.admits(generation)) stale.push({ position, generation });
    entries.push({ recipient: { kind: "session", position, generation }, stamp: authorised.value });
    if (sender.kind === "position") {
      directions.set(position, directingOf(judged.value));
      if (kind === "inform" && !authoriseSend(source, { ...send, kind: "direct" }).ok) mayDirect = false;
    }
  }
  if (stale.length) return err({ code: "message_selection_stale", stale });
  const limits = sender.kind === "position" ? senderLimits(reading.topology, from) : undefined;
  const maximum = limits ? Math.min(30, limits.senderPerHour, limits.senderPerDay) : 30;
  if (sessions.length > maximum)
    return err({ code: "message_too_many_recipients", selected: sessions.length, maximum });
  return ok({
    record: (context) => ({
      to: recordedAddress(to),
      deliveries: entries.map((entry) => ({ ...entry, delivery: newDeliveryId(context) })),
    }),
    directing: (position) => {
      const direction = directions.get(position);
      if (!direction) throw new Error("Unjudged multicast pair");
      return direction;
    },
    mayDirect,
  });
}

/**
 * Whether a position's send passes the limits on sending, judged on the
 * counts read for it at the send's time. Each position recipient is given
 * how the sender stands to it at the version the send is judged at: whether
 * the sender may direct it and it may not direct the sender back, the case
 * in which the pair's day never refuses a directive. A person's send passes
 * without being judged.
 *
 * Throws when a position's send was read no counts, or a person's was, or
 * when the counts name other recipients than {@link Message.counted} does:
 * each a bug in the handler that reads them.
 */
function judgedLimits(
  command: SendMessageAs,
  given: {
    readonly reading: SendReading;
    readonly addressed: Addressed;
    readonly from: Side<Sender>;
    readonly now: Instant;
  },
): Result<undefined, SendLimitReached> {
  const { reading, addressed, from, now } = given;
  if (command.sender.kind === "person") {
    if (reading.counts !== undefined) throw new Error("A person's send was read counts, though it is not limited");
    return ok(undefined);
  }
  const { counts } = reading;
  if (counts === undefined) throw new Error("A position's send was read no counts to judge");
  const expected = Message.counted(command, reading.bindings, reading.positions);
  const named = counts.recipients;
  if (
    named.length !== expected.length ||
    named.some((read, index) => {
      const wanted = expected[index];
      return (
        wanted === undefined ||
        (read.kind === "position"
          ? wanted.kind !== "position" || wanted.position !== read.position
          : wanted.kind !== "person_role" || wanted.role !== read.role)
      );
    })
  ) {
    throw new Error("The counts read for a send name other recipients than the send addresses");
  }
  const recipients: readonly RecipientCounts[] = named.map((read) =>
    read.kind === "position" ? { ...read, directing: addressed.directing(read.position) } : read,
  );
  const result = judgeSend({
    kind: command.kind,
    recipients,
    deliveries: counts.deliveries,
    at: now,
    limits: senderLimits(reading.topology, from),
  });
  if (!result.ok && result.error.limit === "pair_per_day" && result.error.directivePasses && !addressed.mayDirect) {
    const { directivePasses: _hint, ...error } = result.error;
    return err(error);
  }
  return result;
}

/**
 * The limits the sending position is held to, nearest its team first (#381,
 * step 3), by the sender's own side and never the recipient's: the current
 * version's document, so an apply that changes them holds the sender at
 * once, but for a draining sender the document of the version it drains
 * from, as its grants are. A send to a draining position is judged at that
 * position's last version, and its sender is still held to its own limits,
 * so a sender's hourly and daily limits never depend on whom it writes to.
 * The team is the sender's first membership, the one a position holds today.
 */
function senderLimits(topology: Topology, from: Side<Sender>): SendLimits {
  const version = from.kind === "draining" ? from.party.topologyVersion : topology.version;
  const sender = senderAt(topology, { side: from, version });
  if (sender.kind !== "position") throw new Error("A send's limits were asked of a sender that is not a position");
  const [primary] = sender.memberships;
  if (primary === undefined) throw new Error("A position sends with no membership");
  return limitsFor(sourceAt(topology, version).document, primary.team);
}

/**
 * How a position sender stands to the position it sends to, by the grants of
 * the version the send is judged at: one way when the sender may direct it
 * and it may not direct the sender back. Each recipient is judged separately.
 */
function directingOf(judged: { readonly source: AuthoritySource; readonly send: Send }): Directing {
  const { source, send } = judged;
  const { sender, recipient } = send;
  if (sender.kind !== "position" || recipient.kind !== "position") {
    throw new Error("Directing was asked of a send that is not from a position to a position");
  }
  const directs = authoriseSend(source, { sender, recipient, kind: "direct" }).ok;
  const directedBack = authoriseSend(source, { sender: recipient, recipient: sender, kind: "direct" }).ok;
  return directs && !directedBack ? "directs_one_way" : "not_one_way";
}

/** The sender as the authority check sees it, from loaded state alone, or why it may not send. */
function senderParty(command: AddressRequest, reading: SendReading): Result<Side<Sender>, SendError> {
  const { sender } = command;
  switch (sender.kind) {
    case "position": {
      const position = loadedPosition(reading, sender.position);
      const party = positionParty(position, command.topology);
      switch (party.kind) {
        case "unknown":
          return err({ code: "message_sender_unknown" });
        // Before the generation, which a retired position admits none of: it has no session, and a later one
        // never comes, so the sender is told why it stops.
        case "retired":
          return err({ code: "session_position_retired" });
        case "holding":
        case "draining":
          if (!position.admits(sender.generation)) return err({ code: "message_sender_not_current" });
          return ok(party);
        default:
          return unreachable(party);
      }
    }
    case "person": {
      const roles = loadedBindings(reading).rolesOf(sender.person);
      // Judged before the recipient, so a person with no role learns nothing of the topology's positions.
      if (roles.length === 0) return err({ code: "send_not_authorised", grantKind: grantKindFor(command.kind) });
      return ok({
        kind: "holding",
        party: { kind: "person", topology: command.topology, person: sender.person, roles },
      });
    }
    default:
      return unreachable(sender);
  }
}

/** The recipient as the authority check sees it, and each recipient a delivery goes to, or why there is none. */
function recipientParty(
  command: AddressRequest,
  reading: SendReading,
): Result<
  {
    readonly address: RecordedAddressee;
    readonly side: Side<Recipient>;
    readonly recipients: readonly DeliveryRecipient[];
  },
  SendError
> {
  const { to } = command;
  switch (to.kind) {
    case "group":
    case "team":
    case "selection":
      throw new Error("Multicast requires per-session authority");
    case "position":
    case "session": {
      // A session is judged as its position is, and whether it holds the position only once the check allows the send.
      const recipient = loadedPosition(reading, to.position);
      const party = positionParty(recipient, command.topology);
      switch (party.kind) {
        case "unknown":
          return err({ code: "message_recipient_unknown" });
        case "retired":
          return err({ code: "message_recipient_retired" });
        case "holding":
        case "draining":
          return ok({
            address: copyAddressee(to),
            side: party,
            recipients: [
              to.kind === "position"
                ? { kind: "position", position: to.position }
                : { kind: "session", position: to.position, generation: to.generation },
            ],
          });
        default:
          return unreachable(party);
      }
    }
    case "people": {
      const resolved = people(loadedBindings(reading));
      if (!resolved) return err({ code: "message_recipient_unknown" });
      return ok({
        address: resolved.to,
        side: {
          kind: "holding",
          party: { kind: "person_role", topology: command.topology, role: resolved.to.roles[0] },
        },
        recipients: resolved.recipients,
      });
    }
    case "person_role": {
      const holders = loadedBindings(reading).holdersOf(to.role);
      if (holders.length === 0) return err({ code: "message_recipient_unknown" });
      return ok({
        address: copyAddressee(to),
        side: { kind: "holding", party: { kind: "person_role", topology: command.topology, role: to.role } },
        recipients: holders.map((person) => ({ kind: "person", person, role: to.role })),
      });
    }
    default:
      return unreachable(to);
  }
}

/**
 * A party to a send as the check sees it: one that holds its place in the
 * topology's current version, or a position that drains, judged at the
 * version it last held.
 */
type Side<P extends Sender | Recipient> =
  | { readonly kind: "holding"; readonly party: P }
  | { readonly kind: "draining"; readonly party: PositionParty };

/** What a send's position is to the check: a party, unknown, or a position of the topology that is retired. */
type PositionStanding = Side<PositionParty> | { readonly kind: "unknown" } | { readonly kind: "retired" };

/**
 * A position as the check sees it, from its state: unknown for a position
 * never created or of another topology, and retired for one of this topology
 * an apply retired, which is no party, since a retired position holds no
 * membership the topology still has. A draining position is a party at the
 * version it last held, the one it keeps.
 */
function positionParty(position: Position, topology: TopologyName): PositionStanding {
  const { state } = position;
  switch (state.status) {
    case "absent":
      return { kind: "unknown" };
    case "created":
    case "bound":
    case "draining": {
      // Another topology's position is unknown whatever its state, so a sender learns nothing of it.
      if (state.topology !== topology) return { kind: "unknown" };
      const party: PositionParty = {
        kind: "position",
        topology: state.topology,
        topologyVersion: state.topologyVersion,
        memberships: [{ role: state.role, team: state.team }],
      };
      return state.status === "draining" ? { kind: "draining", party } : { kind: "holding", party };
    }
    case "retired":
      if (state.topology !== topology) return { kind: "unknown" };
      return { kind: "retired" };
    default:
      return unreachable(state);
  }
}

/**
 * The grant set a send is judged under and its parties there, or
 * `position_draining` for a send a drain does not allow.
 *
 * A send that names no draining position is judged at the topology's current
 * version, which every other position is at. One that names a draining
 * position is judged at the version that position last held: a draining
 * sender's own, or else a draining recipient's. There a draining sender may
 * send only an inform, and only to a supervisor of its position, and a
 * draining recipient is sent to only by a supervisor of its, one that, if it
 * is not draining itself, still supervises it at the current version too (see
 * {@link supervisesDrained}); a send that names two draining positions meets
 * both rules, each at its own position's version alone, so a draining session
 * still informs every supervisor its last version names, but for one that
 * drains too, which it informs only when it directed that supervisor at the
 * version the supervisor last held. The authority check then judges the send
 * at that version, so a drain narrows what a session may send and never
 * widens it: a draining
 * session informs a supervisor its own `message` grant reaches there, or the
 * owners or admins. A position's membership is its key's team and role, which no apply
 * changes for a key it keeps, so the other party holds at that version what
 * it holds now.
 *
 * Throws when the topology was never applied, never applied the version a
 * draining position keeps, or a party that does not drain is not at its
 * current version: each a bug, since every party passed is of this topology.
 */
function judgedSend(
  topology: Topology,
  sides: { readonly sender: Side<Sender>; readonly recipient: Side<Recipient>; readonly kind: MessageKind },
): Result<{ readonly source: AuthoritySource; readonly send: Send }, SendError> {
  const { sender, recipient, kind } = sides;
  if (sender.kind === "draining") {
    const source = sourceAt(topology, sender.party.topologyVersion);
    const supervisor = recipientAt(topology, { side: recipient, version: source.version });
    if (kind !== "inform" || !supervises(source, { supervisor, position: sender.party })) {
      return err({ code: "position_draining" });
    }
  }
  if (recipient.kind === "draining") {
    const supervisorAt = (version: number): Sender => senderAt(topology, { side: sender, version });
    // A draining sender is judged at the versions its drain and the recipient's left them, as before the
    // grant-now rule: an apply that drained both, by removing the role they share, still leaves it its supervisors.
    const supervised =
      sender.kind === "draining"
        ? supervisesAt(topology, { supervisorAt, drained: recipient.party })
        : supervisesDrained(topology, { supervisorAt, drained: recipient.party, kind });
    if (!supervised) return err({ code: "position_draining" });
  }
  const version =
    sender.kind === "draining"
      ? sender.party.topologyVersion
      : recipient.kind === "draining"
        ? recipient.party.topologyVersion
        : topology.version;
  return ok({
    source: sourceAt(topology, version),
    send: {
      sender: senderAt(topology, { side: sender, version }),
      recipient: recipientAt(topology, { side: recipient, version }),
      kind,
    },
  });
}

/**
 * Whether the party `supervisorAt` gives supervises the draining position
 * `drained` both at the version that position last held and at the
 * topology's current version, and at the current version holds the grant a
 * message of `kind` needs as well: a grant taken away is gone at once, and a
 * grant given after the drain began never reached the position as it was.
 * The current version no longer holds the drained key, and may no longer
 * declare its team or its role, so the position is judged there by the team
 * path and role it last held, taken as if they still stood (see
 * {@link grantedByPath}): an apply that removes the drained position's
 * whole team or its role leaves a supervisor whose own grants it kept able
 * to send to it. `supervisorAt` places the supervisor at a version, as the
 * check asks of every party it is given, and an owner or admin supervises at both
 * through its built-in grant. Only a sender that is not draining is judged
 * here: a draining sender is judged at the drained position's last version
 * alone (see {@link supervisesAt}).
 */
function supervisesDrained(
  topology: Topology,
  asked: {
    readonly supervisorAt: (version: number) => Sender;
    readonly drained: PositionParty;
    readonly kind: MessageKind;
  },
): boolean {
  const { supervisorAt, drained, kind } = asked;
  const current = sourceAt(topology, topology.version);
  const position = (version: number): PositionParty =>
    positionAt(topology, { side: { kind: "draining", party: drained }, version });
  const now = { sender: supervisorAt(current.version), position: position(current.version) };
  return (
    supervisesAt(topology, { supervisorAt, drained }) &&
    grantedByPath(current.document, { grantKind: "direct", ...now }) &&
    grantedByPath(current.document, { grantKind: grantKindFor(kind), ...now })
  );
}

/**
 * Whether the party `supervisorAt` gives supervises the draining position
 * `drained` at the version that position last held, and there alone: how a
 * draining sender is judged as the recipient's supervisor, since a draining
 * session telling a supervisor what is unfinished directs no one.
 */
function supervisesAt(
  topology: Topology,
  asked: { readonly supervisorAt: (version: number) => Sender; readonly drained: PositionParty },
): boolean {
  const { supervisorAt, drained } = asked;
  const last = sourceAt(topology, drained.topologyVersion);
  const position = positionAt(topology, { side: { kind: "draining", party: drained }, version: last.version });
  return supervises(last, { supervisor: supervisorAt(last.version), position });
}

/** The version `version` of `topology`, as the authority check reads it. */
function sourceAt(topology: Topology, version: number): TopologyAppliedV7Payload {
  const applied = topology.at(version);
  if (applied === undefined) {
    throw new Error(`A send is judged at version ${version} of a topology that never applied it`);
  }
  return applied;
}

function senderAt(topology: Topology, at: { readonly side: Side<Sender>; readonly version: number }): Sender {
  const { side, version } = at;
  return side.party.kind === "position"
    ? positionAt(topology, { side: { kind: side.kind, party: side.party }, version })
    : side.party;
}

function recipientAt(topology: Topology, at: { readonly side: Side<Recipient>; readonly version: number }): Recipient {
  const { side, version } = at;
  return side.party.kind === "position"
    ? positionAt(topology, { side: { kind: side.kind, party: side.party }, version })
    : side.party;
}

/**
 * A position party as it holds at `version`: its membership, which no apply
 * changes for a key it keeps. A party that does not drain must be at the
 * topology's current version, as the authority check asks of every party it
 * is given.
 */
function positionAt(
  topology: Topology,
  at: { readonly side: Side<PositionParty>; readonly version: number },
): PositionParty {
  const { side, version } = at;
  const { party } = side;
  if (side.kind === "holding" && party.topologyVersion !== topology.version) {
    throw new Error(
      `Topology ${party.topology} is at version ${topology.version}, but a party of a send is at version ${party.topologyVersion}`,
    );
  }
  return { ...party, topologyVersion: version };
}

// A position or the bindings missing from what was read is a handler that
// did not load what the send names: a bug, so it throws.
function loadedPosition(reading: SendReading, id: PositionId): Position {
  const position = reading.positions.get(id);
  if (position === undefined) throw new Error(`A send names position ${id}, which its handler did not load`);
  return position;
}

function loadedBindings(reading: SendReading): RoleBindings {
  if (reading.bindings === undefined)
    throw new Error("A send names a person, and its handler did not load the role bindings");
  return reading.bindings;
}

function copySender(sender: MessageSender): MessageSender {
  switch (sender.kind) {
    case "position":
      return { kind: "position", position: sender.position, generation: sender.generation };
    case "person":
      return { kind: "person", person: sender.person };
    default:
      return unreachable(sender);
  }
}

function copyAddressee(to: Addressee): Addressee {
  switch (to.kind) {
    case "position":
      return { kind: "position", position: to.position };
    case "session":
      return { kind: "session", position: to.position, generation: to.generation };
    case "person_role":
      return { kind: "person_role", role: to.role };
    default:
      return unreachable(to);
  }
}

function newDeliveryId(context: CallContext): DeliveryId {
  const made = deliveryId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}
