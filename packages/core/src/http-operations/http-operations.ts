import { z } from "zod";
import { type CharterRefusal, fetchCharter } from "../charter-handover/charter-handover.ts";
import { charterChanged } from "../charter-told/charter-told.ts";
import {
  type HandOverError,
  PROCESSING_OUTCOMES,
  type ProcessingAckError,
  type ProcessingOutcome,
  type ReceiptAckError,
} from "../delivery/delivery.ts";
import { type DeliveryId, deliveryId } from "../delivery-id/delivery-id.ts";
import { type TakeOverAnswer, takeOverAnswer } from "../deployment-people/deployment-people.ts";
import {
  type DrainEnded,
  type EndDrainRefusal,
  endDrain,
  endSession,
  type HandedOver,
  type HandOverRefusal,
  handOver,
} from "../drain-end/drain-end.ts";
import type { EnrolmentCodeError, IssuedEnrolmentCode } from "../enrolment-code/enrolment-code.ts";
import { issueEnrolmentCode } from "../enrolment-code/enrolment-code-handlers.ts";
import { type CommandId, commandId, type StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { readOutcome } from "../handler/command-outcome.ts";
import { handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import {
  type CallerRefusal,
  CREDENTIAL_IN_BODY,
  DEPLOYMENT_OWNER,
  type DrainingSessionCall,
  heardFrom,
  type ListenerCaller,
  ownerOf,
  PERSON,
  PERSON_OR_SESSION,
  type PersonCaller,
  RECEIVER,
  type ReceiverRefusal,
  SESSION,
  SESSION_OR_LISTENER,
  sessionOwnerOf,
  storedCommandId,
} from "../http-caller/http-caller.ts";
import { type CommandCall, type MailWait, type Route, route } from "../http-route/http-route.ts";
import { ID_MAX_LENGTH, type Id, type IdConstructor } from "../id/id.ts";
import type { RecordedPerson } from "../identity/identity.ts";
import {
  type Addressing,
  listPositions,
  type PositionList,
  type PositionListError,
} from "../list-positions/list-positions.ts";
import { type FetchedSent, fetchSent } from "../mailbox/fetch-sent.ts";
import {
  ackProcessing,
  ackReceipt,
  countedNotices,
  type FetchedMessage,
  fetchMessage,
  fetchReturn,
  type ListSentError,
  listReturns,
  listSent,
  listUnacked,
  type MailNotice,
  type ReceivedMail,
  type ReceiveError,
  type ReturnedMessage,
  type ReturnsPage,
  type ReturnsRead,
  receiveMail,
  type SentList,
  type SentListed,
  type UnackedPage,
} from "../mailbox/mailbox.ts";
import type { MailboxCaller, ReceiveCaller } from "../mailbox-caller/mailbox-caller.ts";
import { type MailboxToken, mailboxTokenFor } from "../mailbox-token/mailbox-token.ts";
import type { SendError, SendMessage } from "../message/message.ts";
import {
  type ReplyOutcome,
  replyMessage,
  type SendHost,
  type SendOutcome,
  type SentMessage,
  sendMessage,
  storedReplyOutcome,
  storedSendOutcome,
} from "../message/message-handlers.ts";
import type { ReplyError, ReplyMessage } from "../message/reply.ts";
import { type MessageId, messageId } from "../message-id/message-id.ts";
import { type MessageKind, storedMessageKind } from "../message-kind/message-kind.ts";
import {
  type MessageSender,
  storedAddressee,
  storedPositionOrSession,
  storedSessionRecipient,
} from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import type { RemovalEnding } from "../position/position.ts";
import { type SessionCaller, standingOf } from "../position/session-token.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import {
  type PresentedCredential,
  presentedCredential,
  type ReportedIn,
  type ReportInError,
  reportIn,
  reportInWithRoleInvite,
  reportInWithStandingInvite,
} from "../report-in/report-in.ts";
import { err, ok, type Result } from "../result/result.ts";
import { countingOwners } from "../role-bindings/counting-owners.ts";
import { RoleBindings, type RoleBindingsError, storedPersonRoleWithAdmin } from "../role-bindings/role-bindings.ts";
import { bindRole, unbindRole } from "../role-bindings/role-bindings-handlers.ts";
import type { RoleInviteIssueError } from "../role-invite/role-invite.ts";
import { type IssuedRoleInvite, issueRoleInvite } from "../role-invite/role-invite-handlers.ts";
import { Secret } from "../secret/secret.ts";
import type {
  RevokeStandingInviteError,
  StandingInviteAsked,
  StandingInviteIssueError,
} from "../standing-invite/standing-invite.ts";
import { type StandingJoinHarness, storedStandingJoinHarness } from "../standing-invite/standing-invite-events.ts";
import {
  type IssuedStandingInvite,
  issueStandingInvite,
  revokeStandingInvite,
} from "../standing-invite/standing-invite-handlers.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import {
  listStandingInvites,
  type StandingInviteListError,
  type StandingInviteListPage,
} from "../standing-invite-list/standing-invite-list.ts";
import { STANDING_INVITE_MARK } from "../standing-invite-text/standing-invite-text.ts";
import { type Duration, duration, type Instant } from "../time/time.ts";
import type { ApplyRefusal } from "../topology/apply-refusal.ts";
import { type PlanHash, storedPlanHash } from "../topology/plan-hash.ts";
import { type Termination, Topology, type TopologyChange } from "../topology/topology.ts";
import { type AppliedTopology, applyTopology } from "../topology/topology-handlers.ts";
import {
  type GroupDocument,
  LIMIT_NAMES,
  type LimitName,
  type LimitValue,
  storedGroupDocument,
  storedGroupKey,
  storedPositionKey,
  storedTeamPath,
} from "../topology-document/topology-document.ts";
import type { GroupKey } from "../topology-document/topology-names.ts";
import {
  parsePositionKey,
  parseTeamPath,
  type RoleName,
  roleName,
  type TeamPath,
  type TopologyName,
  topologyName,
} from "../topology-document/topology-names.ts";
import {
  type ChangeMark,
  type PlannedFate,
  type PlannedPosition,
  planTopology,
  type TopologyPlan,
  type TopologyPlanError,
} from "../topology-plan/plan-topology.ts";
import type { MailAttentionReason } from "../unattended/unattended.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  closedNow,
  WORKSPACE_CLOSED,
  type WorkspaceClosedRefusal,
} from "../workspace-closing/workspace-closed-refusal.ts";
import type { WorkspaceClosingError } from "../workspace-closing/workspace-closing.ts";
import {
  closeTheWorkspace,
  openTheWorkspace,
  type WorkspaceClosedAt,
  type WorkspaceOpenedAt,
  type WorkspaceOpeningRefusal,
} from "../workspace-closing/workspace-closing-operations.ts";
import { listWorkspacePositions, type WorkspacePositions } from "../workspace-positions/workspace-positions.ts";

// The operations the HTTP boundary serves, one row each: the route's name,
// which is its path under `/v1/`, who may call it, the schema its body parses
// by, the operation, and its answer. The request and answer schemas are
// exported, so a client parses with the same ones.

/** An id of one kind, parsed from a JSON string by its constructor. */
function idOf<Kind extends string>(make: IdConstructor<Kind>): z.ZodType<Id<Kind>, string> {
  return z.string().transform((input, context) => {
    const made = make(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
}

/** The id a client gives a changing call, so retrying it changes nothing: see {@link storedCommandId}. */
const givenCommandId = idOf(commandId);

// An answer's objects keep the keys the CLI knows and drop any other, so a
// key a later server adds reaches no published CLI as a fault: only a key it
// needs, missing or wrong, is one. A request is strict, as every input is.
const answerObject = z.object;

// --- apply_topology ---------------------------------------------------------

/** Apply a topology document, as JSON. The caller is a person. */
export type ApplyTopologyRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly baseVersion: number;
  /** The topology file's parsed form; reading YAML is the client's. */
  readonly document: unknown;
  /** The hash a plan of this apply gave, so the apply is refused if the base or the document has moved since. */
  readonly planHash?: PlanHash;
  /**
   * The keys the document removes whose sessions the apply cuts off rather
   * than leaves to drain: `removed` for every key removed, or the keys named.
   * Absent for none (24 Dec 2026, #259).
   */
  readonly terminate?: Termination;
  /**
   * How long, in milliseconds, each session the apply leaves to drain may
   * take to hand over before its drain expires: whole minutes from
   * `DRAIN_LIMIT_MIN` to `DRAIN_LIMIT_MAX`. Absent for no limit (25 Dec 2026,
   * #297).
   */
  readonly drainLimit?: Duration;
};

/**
 * The shortest drain limit an apply takes: 15 minutes, the presence window,
 * since a session working well may go that long between asks for mail during
 * one long tool call (the owners' ruling on #297, 24 Dec 2026).
 */
export const DRAIN_LIMIT_MIN = 900_000;

/**
 * The longest drain limit an apply takes: 30 days, near enough that the owner
 * who set it still remembers why. A limit is bounded where the route parses
 * it, so the apply's end, its time plus the limit, is a number the log holds
 * exactly and the decision never throws on one.
 */
export const DRAIN_LIMIT_MAX = 2_592_000_000;

/** A drain or collection limit is given in whole minutes, as the owners ruled on #297. */
const DRAIN_LIMIT_STEP = 60_000;

const givenMinuteLimit: z.ZodType<Duration> = z
  .int()
  .min(DRAIN_LIMIT_MIN)
  .max(DRAIN_LIMIT_MAX)
  .multipleOf(DRAIN_LIMIT_STEP)
  .transform((milliseconds, issues) => {
    const made = duration(milliseconds);
    if (made.ok) return made.value;
    issues.addIssue({ code: "custom", message: made.error.code });
    return z.NEVER;
  });

// Required, though any JSON value parses: what the document holds is the topology's to judge.
const givenDocument = z.custom<unknown>((value) => value !== undefined);

const givenTermination: z.ZodType<Termination> = z.union([z.literal("removed"), z.array(storedPositionKey)]);

export const applyTopologyRequest: z.ZodType<ApplyTopologyRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  baseVersion: z.int().min(0),
  document: givenDocument,
  planHash: storedPlanHash.exactOptional(),
  terminate: givenTermination.exactOptional(),
  drainLimit: givenMinuteLimit.exactOptional(),
});

/** What an apply made: the version, and each position's key with the id it was given. */
export type AppliedTopologyAnswer = {
  readonly topology: string;
  readonly version: number;
  readonly positions: readonly { readonly key: string; readonly id: string }[];
  /**
   * The keys of the positions the apply terminated, and how many deliveries
   * at the positions it retired are still to go back to their senders: 0
   * once every return ran. Sent only to a client that reads the charter
   * header, since the released CLIs up to 0.5.0 read this answer strictly.
   */
  readonly terminated?: readonly string[];
  readonly unreturned?: number;
};

export const appliedTopologyAnswer: z.ZodType<AppliedTopologyAnswer> = answerObject({
  topology: z.string(),
  version: z.int(),
  positions: z.array(answerObject({ key: z.string(), id: z.string() })),
  terminated: z.array(z.string()).exactOptional(),
  unreturned: z.int().min(0).exactOptional(),
});

// The person, or for a session the position without its generation, as for
// every command below but where one says otherwise.
const byOwner = ({
  operation,
  caller,
  input,
}: CommandCall<PersonCaller | SessionCaller, { readonly commandId: CommandId }>): Promise<CommandId> =>
  storedCommandId({ operation, owner: ownerOf(caller), given: input.commandId });

const applyTopologyRoute: Route<CallerRefusal | ApplyRefusal> = route({
  caller: PERSON,
  input: applyTopologyRequest,
  command: byOwner,
  run: async (host, call) => {
    const { caller, input, context, readsCharter } = call;
    const applied = await applyTopology(host, {
      command: {
        commandId: await byOwner(call),
        topology: input.topology,
        baseVersion: input.baseVersion,
        document: input.document,
        appliedBy: caller,
        ...(input.planHash === undefined ? {} : { planHash: input.planHash }),
        ...(input.terminate === undefined ? {} : { terminate: input.terminate }),
        ...(input.drainLimit === undefined ? {} : { drainLimit: input.drainLimit }),
      },
      context,
    });
    return applied.ok ? ok({ applied: applied.value, readsCharter }) : applied;
  },
  answer: appliedFrom,
});

// The apply's own event comes first in its outcome; the policies' follow it.
function appliedFrom(answered: {
  readonly applied: AppliedTopology;
  readonly readsCharter: boolean;
}): AppliedTopologyAnswer {
  const { applied: outcome, readsCharter } = answered;
  const [first] = outcome.events;
  if (first?.stream.kind !== Topology.streamKind)
    throw new Error("ApplyTopology stored an outcome that does not open with its own event");
  const applied = parseEvent(Topology, first);
  const answer = {
    topology: applied.stream.id,
    version: applied.payload.version,
    positions: applied.payload.positions,
  };
  return readsCharter
    ? {
        ...answer,
        terminated: [...applied.payload.terminated, ...outcome.terminatedGroupKeys],
        unreturned: outcome.unreturned,
      }
    : answer;
}

// --- issue_enrolment_code ---------------------------------------------------

/** Issue an enrolment code for a position of a topology. The caller is an owner of the topology. */
export type IssueEnrolmentCodeRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly position: PositionId;
  /** In milliseconds; an hour when absent. */
  readonly lifetime?: Duration;
};

export const issueEnrolmentCodeRequest: z.ZodType<IssueEnrolmentCodeRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  position: idOf(positionId),
  lifetime: z
    .int()
    .min(0)
    .transform((input, context) => {
      const made = duration(input);
      if (made.ok) return made.value;
      context.issues.push({ code: "custom", input, message: made.error.code });
      return z.NEVER;
    })
    .exactOptional(),
});

/** An issued code, with its text in `code`: give it to the session that is to report in, and nowhere else. */
export type IssuedEnrolmentCodeAnswer = {
  readonly id: string;
  readonly position: string;
  readonly expiresAt: number;
  readonly code: string;
};

export const issuedEnrolmentCodeAnswer: z.ZodType<IssuedEnrolmentCodeAnswer> = answerObject({
  id: z.string(),
  position: z.string(),
  expiresAt: z.int(),
  code: z.string(),
});

const issueEnrolmentCodeRoute: Route<CallerRefusal | EnrolmentCodeError> = route({
  caller: PERSON,
  input: issueEnrolmentCodeRequest,
  command: byOwner,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const { commandId: _given, lifetime, ...named } = input;
    const stored = await byOwner(call);
    const command = { commandId: stored, ...named, issuedBy: caller };
    return issueEnrolmentCode(host, {
      command: lifetime === undefined ? command : { ...command, lifetime },
      context,
    });
  },
  answer: (issued: IssuedEnrolmentCode) => ({
    id: issued.id,
    position: issued.position,
    expiresAt: issued.expiresAt,
    code: issued.text.reveal(),
  }),
});

// --- issue_role_invite ------------------------------------------------------

/**
 * Issue an invite to a role in a team of a topology, for `uses` sessions (1
 * when absent). The caller is an owner of the topology.
 */
export type IssueRoleInviteRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly uses?: number;
  /** In milliseconds; an hour when absent. */
  readonly lifetime?: Duration;
} & ({ readonly group: GroupKey } | { readonly team: TeamPath; readonly role: RoleName });

const roleFields = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  team: z.string().transform((input, context) => {
    const made = parseTeamPath(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  }),
  role: idOf(roleName),
  uses: z.int().exactOptional(),
  lifetime: z
    .int()
    .min(0)
    .transform((input, context) => {
      const made = duration(input);
      if (made.ok) return made.value;
      context.issues.push({ code: "custom", input, message: made.error.code });
      return z.NEVER;
    })
    .exactOptional(),
});

export const issueRoleInviteRequest: z.ZodType<IssueRoleInviteRequest> = roleFields
  .partial({ team: true, role: true })
  .extend({ group: storedGroupKey.exactOptional() })
  .transform(({ group, team, role, ...fields }, ctx) => {
    if (group !== undefined && team === undefined && role === undefined) return { ...fields, group };
    if (group === undefined && team !== undefined && role !== undefined) return { ...fields, team, role };
    ctx.issues.push({
      code: "custom",
      input: undefined,
      path: [group !== undefined ? "group" : team === undefined ? "team" : "role"],
      message: "Give a group or a team and role",
    });
    return z.NEVER;
  });

/** An issued invite, with its text in `code`: give it to the sessions that are to join, and nowhere else. */
export type IssuedRoleInviteAnswer = {
  readonly group?: string;
  readonly id: string;
  readonly topology: string;
  readonly team: string;
  readonly role: string;
  readonly uses: number;
  readonly expiresAt: number;
  readonly code: string;
};

export const issuedRoleInviteAnswer: z.ZodType<IssuedRoleInviteAnswer> = answerObject({
  group: z.string().exactOptional(),
  id: z.string(),
  topology: z.string(),
  team: z.string(),
  role: z.string(),
  uses: z.int(),
  expiresAt: z.int(),
  code: z.string(),
});

const issueRoleInviteRoute: Route<CallerRefusal | RoleInviteIssueError> = route({
  caller: PERSON,
  input: issueRoleInviteRequest,
  command: byOwner,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const { commandId: _given, uses, lifetime, ...named } = input;
    const stored = await byOwner(call);
    return issueRoleInvite(host, {
      command: {
        commandId: stored,
        ...named,
        issuedBy: caller,
        ...(uses === undefined ? {} : { uses }),
        ...(lifetime === undefined ? {} : { lifetime }),
      },
      context,
    });
  },
  answer: (issued: IssuedRoleInvite) => ({
    id: issued.id,
    topology: issued.topology,
    ...(issued.group === undefined ? {} : { group: issued.group }),
    team: issued.team,
    role: issued.role,
    uses: issued.uses,
    expiresAt: issued.expiresAt,
    code: issued.text.reveal(),
  }),
});

// --- issue_standing_invite, list_standing_invites and revoke_standing_invite --

/** A text read by a parser that returns a `Result`, its error's code the issue's message. */
function parsedBy<T>(parse: (input: string) => Result<T, { readonly code: string }>): z.ZodType<T, string> {
  return z.string().transform((input, context) => {
    const made = parse(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
}

/**
 * Issue a standing invite in a topology (#490): to one position by its key,
 * or to a role in a team for some seats, 1 when absent, lasting `lifetime`
 * milliseconds, 90 days when absent. `direct` is the owner's word that the
 * role may direct. The caller is an owner of the topology.
 */
export type IssueStandingInviteRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly covers: StandingInviteAsked;
  readonly lifetime?: Duration;
  readonly replaces?: StandingInviteId;
};

const ownersWord = z.literal("allowed").exactOptional();

export const issueStandingInviteRequest: z.ZodType<IssueStandingInviteRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  covers: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("group"),
      group: storedGroupKey,
      seats: z.int().exactOptional(),
      direct: ownersWord,
    }),
    z.strictObject({ kind: z.literal("position"), position: parsedBy(parsePositionKey), direct: ownersWord }),
    z.strictObject({
      kind: z.literal("role"),
      team: parsedBy(parseTeamPath),
      role: idOf(roleName),
      // Any integer: whether it is in range is the invite's to judge, as `standing_invite_seats_out_of_range`.
      seats: z.int().exactOptional(),
      direct: ownersWord,
    }),
  ]),
  lifetime: z
    .int()
    .min(0)
    .transform((input, context) => {
      const made = duration(input);
      if (made.ok) return made.value;
      context.issues.push({ code: "custom", input, message: made.error.code });
      return z.NEVER;
    })
    .exactOptional(),
  replaces: idOf(standingInviteId).exactOptional(),
});

/** What a standing invite covers, as an answer gives it: numbered positions or a group. */
export type StandingInviteCoversAnswer =
  | {
      readonly kind: "group";
      readonly group: string;
      readonly role: string;
      readonly appliedIn: number;
      readonly seats: number;
      readonly direct: "allowed" | "not_allowed";
    }
  | { readonly kind: "position"; readonly position: string; readonly direct: "allowed" | "not_allowed" }
  | {
      readonly kind: "role";
      readonly team: string;
      readonly role: string;
      readonly positions: readonly string[];
      readonly seats: number;
      readonly direct: "allowed" | "not_allowed";
    };

const standingInviteCoversAnswer: z.ZodType<StandingInviteCoversAnswer> = z.discriminatedUnion("kind", [
  answerObject({
    kind: z.literal("group"),
    group: z.string(),
    role: z.string(),
    appliedIn: z.int(),
    seats: z.int(),
    direct: z.enum(["allowed", "not_allowed"]),
  }),
  answerObject({ kind: z.literal("position"), position: z.string(), direct: z.enum(["allowed", "not_allowed"]) }),
  answerObject({
    kind: z.literal("role"),
    team: z.string(),
    role: z.string(),
    positions: z.array(z.string()),
    seats: z.int(),
    direct: z.enum(["allowed", "not_allowed"]),
  }),
]);

/** An issued standing invite, with its text in `code`: put it in an environment's settings, and nowhere else. */
export type IssuedStandingInviteAnswer = {
  readonly id: string;
  readonly topology: string;
  readonly covers: StandingInviteCoversAnswer;
  readonly expiresAt: number;
  readonly code: string;
};

export const issuedStandingInviteAnswer: z.ZodType<IssuedStandingInviteAnswer> = answerObject({
  id: z.string(),
  topology: z.string(),
  covers: standingInviteCoversAnswer,
  expiresAt: z.int(),
  code: z.string(),
});

/**
 * An issue's command id is scoped to the invite it replaces too, so a client
 * that sends one id again naming another invite, or none, issues afresh
 * rather than meeting the outcome stored for what it first asked. A
 * replacement is stored under an operation word of its own, which always
 * passes one part: {@link storedCommandId} keeps two callers apart only
 * while one word passes as many parts on every call, and an owner's id may
 * hold a colon. A plain issue passes none, so the ids it stored before the
 * chain was built (#493) stay where they were.
 */
const byOwnerReplacing = ({
  operation,
  caller,
  input,
}: CommandCall<
  PersonCaller,
  { readonly commandId: CommandId; readonly replaces?: StandingInviteId }
>): Promise<CommandId> =>
  input.replaces === undefined
    ? storedCommandId({ operation, owner: ownerOf(caller), given: input.commandId })
    : storedCommandId({
        operation: `${operation}_replacing`,
        owner: ownerOf(caller),
        given: input.commandId,
        about: [input.replaces],
      });

const issueStandingInviteRoute: Route<CallerRefusal | StandingInviteIssueError> = route({
  caller: PERSON,
  input: issueStandingInviteRequest,
  command: byOwnerReplacing,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const { commandId: _given, lifetime, replaces, ...named } = input;
    const stored = await byOwnerReplacing(call);
    return issueStandingInvite(host, {
      command: {
        commandId: stored,
        ...named,
        issuedBy: caller,
        ...(lifetime === undefined ? {} : { lifetime }),
        ...(replaces === undefined ? {} : { replaces }),
      },
      context,
    });
  },
  answer: (issued: IssuedStandingInvite) => ({
    id: issued.id,
    topology: issued.topology,
    covers: issued.covers,
    expiresAt: issued.expiresAt,
    code: issued.text.reveal(),
  }),
});

/**
 * List a topology's standing invites from the cursor `after`: 0 the first
 * time, then the `next` the last page returned, while `more` is true. The
 * caller is an owner of the topology. A read: no command id, and no
 * invite's text, which no table keeps.
 */
export type ListStandingInvitesRequest = { readonly topology: TopologyName; readonly after: number };

export const listStandingInvitesRequest: z.ZodType<ListStandingInvitesRequest> = z.strictObject({
  topology: idOf(topologyName),
  after: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/** One standing invite as {@link ListedStandingInvitesAnswer} carries it, times in milliseconds since the epoch. */
export type ListedStandingInviteAnswer = {
  readonly id: string;
  readonly topology: string;
  readonly covers: StandingInviteCoversAnswer;
  readonly issuedAt: number;
  readonly issuedBy: string;
  readonly expiresAt: number;
  /** How many sessions it bound. */
  readonly joins: number;
  /** When it last bound a session; absent while it has bound none. */
  readonly lastJoinedAt?: number;
  /** When an owner revoked it; absent while none has. */
  readonly revokedAt?: number;
  /** When a later invite's issue replaced it, and that invite's id; absent while none has. Since #493's second change. */
  readonly replaced?: { readonly at: number; readonly by: string };
  /** Present when a `direct` grant of the role it covers refuses every join, since it was issued without the owner's word. */
  readonly refused?: "direct_not_allowed";
};

/** A page of a topology's standing invites, at most 100, the cursor to list from next, and whether more follow it. */
export type ListedStandingInvitesAnswer = {
  readonly invites: readonly ListedStandingInviteAnswer[];
  readonly next: number;
  readonly more: boolean;
};

export const listedStandingInvitesAnswer: z.ZodType<ListedStandingInvitesAnswer> = answerObject({
  invites: z.array(
    answerObject({
      id: z.string(),
      topology: z.string(),
      covers: standingInviteCoversAnswer,
      issuedAt: z.int(),
      issuedBy: z.string(),
      expiresAt: z.int(),
      joins: z.int().min(0),
      lastJoinedAt: z.int().exactOptional(),
      revokedAt: z.int().exactOptional(),
      replaced: answerObject({ at: z.int(), by: z.string() }).exactOptional(),
      refused: z.literal("direct_not_allowed").exactOptional(),
    }),
  ),
  next: z.int(),
  more: z.boolean(),
});

const listStandingInvitesRoute: Route<CallerRefusal | StandingInviteListError> = route({
  caller: PERSON,
  input: listStandingInvitesRequest,
  run: (host, { caller, input }) => listStandingInvites(host, { topology: input.topology, caller, after: input.after }),
  answer: (page: StandingInviteListPage): ListedStandingInvitesAnswer => ({
    invites: page.entries.map(({ cursor: _cursor, invite, ...entry }) => ({ id: invite, ...entry })),
    next: page.next,
    more: page.more,
  }),
});

/**
 * Revoke a standing invite of `topology` for new joins; the sessions that
 * joined by it stay. The caller is an owner of that topology, and an invite
 * of another is refused as `standing_invite_unknown`, as one never issued is.
 */
export type RevokeStandingInviteRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly invite: StandingInviteId;
};

export const revokeStandingInviteRequest: z.ZodType<RevokeStandingInviteRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  invite: idOf(standingInviteId),
});

/** What a revoke answers: the invite it revoked. */
export type RevokedStandingInviteAnswer = { readonly invite: string };

export const revokedStandingInviteAnswer: z.ZodType<RevokedStandingInviteAnswer> = answerObject({
  invite: z.string(),
});

// The person and the invite: the revoke throws when a stored outcome is for another invite. The topology too, since
// the owner is judged against it, so an id reused for another topology is judged again, not replayed.
const revokeStandingInviteCommand = ({
  operation,
  caller,
  input,
}: CommandCall<PersonCaller, RevokeStandingInviteRequest>): Promise<CommandId> =>
  storedCommandId({
    operation,
    owner: ownerOf(caller),
    given: input.commandId,
    about: [input.topology, input.invite],
  });

/**
 * A revoke's refusal as the route answers it. The model's codes for an invite
 * not there and one revoked already are a join's too, where the invite is the
 * credential and they answer 401; a revoke's caller is an owner whose token
 * checked, so the route gives them codes of its own, about its target.
 */
export type RevokeStandingInviteRefusalAnswer =
  /** No invite of that id was issued, or it is another topology's, which the answer does not tell apart. */
  | { readonly code: "standing_invite_unknown" }
  | { readonly code: "standing_invite_not_owner" }
  /** The invite was revoked already, by this owner or another. */
  | { readonly code: "standing_invite_already_revoked" };

function revokeRefusalAnswer(error: RevokeStandingInviteError): RevokeStandingInviteRefusalAnswer {
  switch (error.code) {
    case "standing_invite_invalid":
      return { code: "standing_invite_unknown" };
    case "standing_invite_not_owner":
      return error;
    case "standing_invite_revoked":
      return { code: "standing_invite_already_revoked" };
    default:
      return unreachable(error);
  }
}

const revokeStandingInviteRoute: Route<CallerRefusal | RevokeStandingInviteRefusalAnswer> = route({
  caller: PERSON,
  input: revokeStandingInviteRequest,
  command: revokeStandingInviteCommand,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const stored = await revokeStandingInviteCommand(call);
    const revoked = await revokeStandingInvite(host, {
      command: { commandId: stored, topology: input.topology, invite: input.invite, revokedBy: caller },
      context,
    });
    return revoked.ok ? ok({ invite: input.invite }) : err(revokeRefusalAnswer(revoked.error));
  },
  answer: (revoked: { readonly invite: StandingInviteId }): RevokedStandingInviteAnswer => revoked,
});

// --- report_in --------------------------------------------------------------

/**
 * The longest text a credential `report_in` takes can have: a standing
 * invite's, its mark, an id, a dot and 64 hex digits (#490). An enrolment
 * code or a role invite is the same without the mark. A longer one cannot be
 * a credential, and is refused before it is checked.
 */
export const ENROLMENT_CODE_TEXT_MAX: number = STANDING_INVITE_MARK.length + ID_MAX_LENGTH + 1 + 64;

/**
 * Report in with an enrolment code's, a role invite's or a standing invite's
 * text. There is no caller: the credential is the call's. A standing join
 * may also give the harness id it read and the session the CLI keeps for it
 * under that id, which only a standing invite reads.
 */
export type ReportInRequest = {
  readonly commandId: CommandId;
  readonly code: Secret<string>;
  readonly harness?: StandingJoinHarness;
  readonly session?: { readonly position: PositionId; readonly generation: number };
};

export const reportInRequest: z.ZodType<ReportInRequest> = z.strictObject({
  commandId: givenCommandId,
  code: z
    .string()
    .max(ENROLMENT_CODE_TEXT_MAX)
    .transform((text) => new Secret(text)),
  harness: storedStandingJoinHarness.exactOptional(),
  session: z.strictObject({ position: idOf(positionId), generation: z.int().min(1) }).exactOptional(),
});

const roleInTeam = answerObject({ role: z.string(), team: z.string() });
const roles = z.array(roleInTeam);
const peopleRoles = z.array(z.string());

/** A charter, as {@link ReportedInAnswer} carries it. */
export type CharterAnswer = {
  readonly topology: string;
  readonly version: number;
  readonly team: string;
  readonly role: string;
  readonly directedBy: readonly { readonly role: string; readonly team: string }[];
  readonly messagedOnlyBy: readonly { readonly role: string; readonly team: string }[];
  readonly mayDirect: readonly { readonly role: string; readonly team: string }[];
  readonly mayMessage: readonly { readonly role: string; readonly team: string }[];
  readonly mayReadThreadsOf: readonly { readonly role: string; readonly team: string }[];
  readonly directedByPeople: readonly string[];
  readonly messagedOnlyByPeople: readonly string[];
  readonly mayDirectPeople: readonly string[];
  readonly mayMessagePeople: readonly string[];
  readonly text: string;
};

const charterAnswer: z.ZodType<CharterAnswer> = answerObject({
  topology: z.string(),
  version: z.int(),
  team: z.string(),
  role: z.string(),
  directedBy: roles,
  messagedOnlyBy: roles,
  mayDirect: roles,
  mayMessage: roles,
  mayReadThreadsOf: roles,
  directedByPeople: peopleRoles,
  messagedOnlyByPeople: peopleRoles,
  mayDirectPeople: peopleRoles,
  mayMessagePeople: peopleRoles,
  text: z.string(),
});

/**
 * What a session that reported in learns, as `reportIn` returns it, with the
 * session token in `token` and the mailbox token's text in
 * `mailboxToken.text`.
 */
export type ReportedInAnswer = {
  readonly position: string;
  readonly key: string;
  readonly team: string;
  readonly role: string;
  readonly generation: number;
  readonly charters: readonly CharterAnswer[];
  readonly token: string;
  readonly mailboxToken: { readonly text: string; readonly validUntil: number };
  /**
   * `returns` and `moreReturns` are in it only for a request that reads
   * returns, by `politburo-returns: reads`, since a CLI up to 0.5.0 reads it with
   * a strict schema, and are in it together or not at all.
   */
  readonly mail: {
    readonly notices: readonly MailNoticeAnswer[];
    readonly next: number;
    readonly more: boolean;
  } & (
    | { readonly returns?: never; readonly moreReturns?: never }
    | { readonly returns: readonly MailEntryAnswer[]; readonly moreReturns: boolean }
  );
};

/** A delivery or return by its cursor. Only deliveries can show an audience count. */
type MailNoticeAnswer = MailEntryAnswer & { readonly collectBy?: number; readonly otherRecipients?: number };
type MailEntryAnswer = {
  readonly delivery: string;
  readonly message: string;
  readonly cursor: number;
};

const mailEntryAnswer = answerObject({
  delivery: z.string(),
  message: z.string(),
  cursor: z.int(),
});

const mailNoticeAnswer = mailEntryAnswer.extend({
  collectBy: z.int().exactOptional(),
  otherRecipients: z.int().positive().exactOptional(),
});

// Before #205 clients rejected unknown keys. A request reading charter
// changes can also read notices with an outstanding collection deadline.
function compatibleNotices(notices: readonly MailNotice[], readsCharter: boolean): readonly MailNotice[] {
  return readsCharter ? notices : notices.map(({ collectBy: _deadline, ...notice }) => notice);
}

const mailAnswerBase = {
  notices: z.array(mailNoticeAnswer),
  next: z.int(),
  more: z.boolean(),
};

export const reportedInAnswer: z.ZodType<ReportedInAnswer> = answerObject({
  position: z.string(),
  key: z.string(),
  team: z.string(),
  role: z.string(),
  generation: z.int(),
  charters: z.array(charterAnswer),
  token: z.string(),
  mailboxToken: answerObject({ text: z.string(), validUntil: z.int() }),
  // Each member names both keys, so one without the other matches neither.
  mail: z.union([
    answerObject({
      ...mailAnswerBase,
      returns: z.never().exactOptional(),
      moreReturns: z.never().exactOptional(),
    }),
    answerObject({ ...mailAnswerBase, returns: z.array(mailEntryAnswer), moreReturns: z.boolean() }),
  ]),
});

const reportInRoute: Route<ReportInError | WorkspaceClosedRefusal> = route({
  caller: CREDENTIAL_IN_BODY,
  input: reportInRequest,
  run: async (
    host,
    { operation, input, context, readsReturns, readsMulticast, readsCharter, sessionLink },
  ): Promise<Result<ReportedIn, ReportInError | WorkspaceClosedRefusal>> => {
    // The text is an enrolment code, a role invite or a standing invite, told
    // by which kind it checks as. A text that checks as none stores nothing,
    // and is refused as a code, as it was before invites came.
    const presented = await presentedCredential(host, input.code);
    if (presented === undefined) return err({ code: "enrolment_code_invalid" });

    // A closed workspace binds no session (#455, part 2): refused before the
    // command is handled, so it stores nothing, a code stays unredeemed and
    // an invite keeps its uses, and a retry is answered alike while closed.
    if (await closedNow(host)) return err(WORKSPACE_CLOSED);
    // The command belongs to the credential it presents, named by its id,
    // which is not secret and is the same on a retry. A code is redeemed
    // once, so its id alone scopes the command; an invite is redeemed by
    // several sessions, each under the command id its client gives.
    const owner = { kind: presented.kind, id: presented.id };
    const stored = await storedCommandId({ operation, owner, given: input.commandId });
    // A client that reads returns is given them beside its mail, a released one none.
    const returns = readsReturns ? "given" : "passed_over";
    const reported = await reportedBy(host, { presented, input, commandId: stored, context, returns });
    // A contact of the session it bound, the first of its generation, which
    // starts that generation's record. A retry records it again, at its own
    // time; for a binding a later one replaced, it writes nothing.
    // Not an ask for mail, though its answer lists the mail waiting: only a
    // listener's receive says the session goes on asking.
    // The link the request carries is the session's that reported in, kept
    // for the generation it bound. The report-in's handler marked the mail its
    // binding holds for the alarm in the binding's own transaction (#14, step
    // 2, change 3, and the gap after it); this finds that mark, or one kept,
    // and asks wake for it, since a session that never listens is the one a
    // person would want told of.
    if (!reported.ok) return reported;
    await heardFrom(host, {
      session: reported.value,
      now: context.now,
      kind: "other",
      marks: "unread_mail",
      ...(sessionLink === undefined ? {} : { link: sessionLink }),
    });
    const { mail } = reported.value;
    return ok({
      ...reported.value,
      mail: {
        ...mail,
        notices: compatibleNotices(await countedNotices(host, mail.notices, readsMulticast), readsCharter),
      },
    });
  },
  answer: (reported: ReportedIn) => ({
    position: reported.position,
    key: reported.key,
    team: reported.team,
    role: reported.role,
    generation: reported.generation,
    charters: reported.charters,
    token: reported.token.reveal(),
    mailboxToken: { text: reported.mailboxToken.text.reveal(), validUntil: reported.mailboxToken.validUntil },
    mail: reported.mail,
  }),
});

/**
 * The report-in the presented credential's kind calls for. Only a standing
 * join reads the harness and the kept session: a code or a role invite
 * binds as it always has, whatever they say, since a person may put either
 * where a standing invite was meant to go and the CLI cannot tell.
 */
function reportedBy(
  host: Host,
  {
    presented,
    input,
    commandId,
    context,
    returns,
  }: {
    readonly presented: PresentedCredential;
    readonly input: ReportInRequest;
    readonly commandId: CommandId;
    readonly context: CallContext;
    readonly returns: ReturnsRead;
  },
): Promise<Result<ReportedIn, ReportInError>> {
  switch (presented.kind) {
    case "enrolment_code":
      return reportIn(host, { command: { commandId, code: input.code }, context, returns });
    case "role_invite":
      return reportInWithRoleInvite(host, { command: { commandId, invite: input.code }, context, returns });
    case "standing_invite":
      return reportInWithStandingInvite(host, {
        command: {
          commandId,
          invite: input.code,
          ...(input.harness === undefined ? {} : { harness: input.harness }),
          ...(input.session === undefined ? {} : { kept: input.session }),
        },
        context,
        returns,
      });
    default:
      return unreachable(presented);
  }
}

// --- bind_role and unbind_role -----------------------------------------------

/**
 * Bind a person to a role in a topology, or unbind them. The caller is a
 * person, and the operation judges whether they are an owner of the topology.
 */
export type RoleBindingRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  /** The person's workspace user id, as the host's identity names them. */
  readonly person: string;
  readonly role: "owner" | "admin";
};

const roleBindingRequest: z.ZodType<RoleBindingRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  // Any text: whether it is a person's id is the operation's to judge, as `role_binding_person_invalid`.
  person: z.string(),
  role: storedPersonRoleWithAdmin,
});

export const bindRoleRequest: z.ZodType<RoleBindingRequest> = roleBindingRequest;
export const unbindRoleRequest: z.ZodType<RoleBindingRequest> = roleBindingRequest;

/**
 * The binding a command made or removed, read from its stored event: so a
 * client that reused a command id for another binding sees which one the id
 * stands for.
 */
export type RoleBindingAnswer = { readonly topology: string; readonly person: string; readonly role: string };

export const roleBindingAnswer: z.ZodType<RoleBindingAnswer> = answerObject({
  topology: z.string(),
  person: z.string(),
  role: z.string(),
});

const bindRoleRoute: Route<CallerRefusal | RoleBindingsError> = route({
  caller: PERSON,
  input: bindRoleRequest,
  command: byOwner,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const { commandId: _given, ...named } = input;
    // The person alone: `bindRole` replays by command id and checks nothing against the stored outcome.
    const stored = await byOwner(call);
    return handle(host, {
      handler: bindRole,
      command: { commandId: stored, ...named, boundBy: caller },
      context,
    });
  },
  answer: bindingFrom,
});

const unbindRoleRoute: Route<CallerRefusal | RoleBindingsError> = route({
  caller: PERSON,
  input: unbindRoleRequest,
  command: byOwner,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const { commandId: _given, ...named } = input;
    const stored = await byOwner(call);
    // Asked before the command, since the host's answer is I/O no decision makes.
    const counting =
      named.role === "owner"
        ? await countingOwners(host, {
            topology: named.topology,
            person: named.person,
            unboundBy: caller.id,
          })
        : [];
    return handle(host, {
      handler: unbindRole,
      command: { commandId: stored, ...named, unboundBy: caller, counting },
      context,
    });
  },
  answer: bindingFrom,
});

// The binding's own event comes first in its outcome; a policy's would follow it.
function bindingFrom(outcome: readonly StoredEvent[]): RoleBindingAnswer {
  const [first] = outcome;
  if (first?.stream.kind !== RoleBindings.streamKind)
    throw new Error("A role binding stored an outcome that does not open with its own event");
  const event = parseEvent(RoleBindings, first);
  // Only a binding or an unbinding stores an outcome a route answers; a
  // takeover is the control plane's, and no route takes it.
  if (event.type === "RoleReassigned") throw new Error("A role binding stored an outcome that opens with a takeover");
  return { topology: event.stream.id, person: event.payload.person, role: event.payload.role };
}

// --- send ---------------------------------------------------------------------

/**
 * Send a message from the caller, a person or a position's session, in a
 * topology. The body is text, carried as a JSON string; the reference, when
 * given, an opaque URI.
 */
export type SendRequest = {
  readonly collectWithin?: Duration;
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly to: SendMessage["to"];
  readonly kind: MessageKind;
  readonly body: string;
  readonly reference?: string;
};

const messageFields = {
  commandId: givenCommandId,
  topology: idOf(topologyName),
  kind: storedMessageKind,
  // Any text, the empty text too: its size and form are the send's to judge, as
  // `message_body_empty`, `message_body_too_large` and `message_body_invalid`.
  body: z.string(),
  // Any text: whether it is a reference is the send's to judge, as `message_reference_invalid`.
  reference: z.string().exactOptional(),
};

export const sendRequest: z.ZodType<SendRequest> = z
  .strictObject({
    ...messageFields,
    collectWithin: givenMinuteLimit.exactOptional(),
    to: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("team"), team: storedTeamPath }),
      z.strictObject({ kind: z.literal("group"), group: storedGroupKey }),
      z.strictObject({
        kind: z.literal("selection"),
        sessions: z
          .array(z.strictObject({ position: idOf(positionId), generation: z.int().min(1) }))
          .min(1)
          .max(30),
      }),
      z.strictObject({ kind: z.literal("position"), position: idOf(positionId) }),
      // One session of a position, which a server from before #360 part 5 refuses as `request_invalid`.
      z.strictObject({ kind: z.literal("session"), position: idOf(positionId), generation: z.int().min(1) }),
      z.strictObject({ kind: z.literal("person_role"), role: storedPersonRoleWithAdmin }),
      z.strictObject({ kind: z.literal("people") }),
    ]),
  })
  .refine(({ collectWithin, to }) => collectWithin === undefined || to.kind === "position" || to.kind === "session", {
    path: ["collectWithin"],
  });

/** The target is the caller's claim about the source sender, checked before receipt. */
export type ReplyRequest = Omit<SendRequest, "to" | "collectWithin"> & Pick<ReplyMessage, "source" | "to">;
export const replyRequest: z.ZodType<ReplyRequest> = z.strictObject({
  ...messageFields,
  source: idOf(deliveryId),
  to: z.union([storedSessionRecipient, z.strictObject({ kind: z.literal("person") })]),
});

/** A message stored: its id, and the id of each of its deliveries. Who the recipients are is left out. */
export type SentAnswer = {
  readonly closedAt?: number;
  readonly collectBy?: number;
  readonly message: string;
  readonly deliveries: readonly string[];
};

export const sentAnswer: z.ZodType<SentAnswer> = answerObject({
  closedAt: z.int().exactOptional(),
  collectBy: z.int().exactOptional(),
  message: z.string(),
  deliveries: z.array(z.string()),
});

/**
 * A later session retried, under the same command id, a send of an earlier
 * session of its position that was refused as `message_sender_not_current`:
 * that refusal told the earlier session to stop, and is not this one's. The
 * message was not sent; send it again under a new command id.
 */
export type MessageSenderEarlierSession = { readonly code: "message_sender_earlier_session" };

type InvalidLimit = { readonly code: "request_invalid"; readonly path: readonly ["collectWithin"] };

const sendRoute = messageRoute<SendRequest, SendError | InvalidLimit>(sendRequest, async (host, call) => {
  const { command, context } = call;
  // A retry needs only the stored deadline. Check for a prior outcome
  // only if a new send could not represent the first late millisecond.
  if (command.collectWithin !== undefined && !Number.isSafeInteger(context.now + command.collectWithin + 1)) {
    const earlier = await host.storage.transaction((tx) => readOutcome(tx, command.commandId));
    if (earlier === undefined) return err({ code: "request_invalid", path: ["collectWithin"] });
  }
  return sendMessage(host, call);
});
const replyRoute = messageRoute<ReplyRequest, ReplyError>(replyRequest, replyMessage);

/** Only the checked single target, with no source delivery or collection deadline. */
export type BrowserSendRequest = Omit<SendRequest, "to" | "collectWithin"> & {
  readonly to: Extract<SendRequest["to"], { kind: "position" | "session" }>;
};
export const browserSendRequest: z.ZodType<BrowserSendRequest> = z.strictObject({
  ...messageFields,
  to: storedPositionOrSession,
});
type BrowserSend = { readonly caller: PersonCaller; readonly input: BrowserSendRequest };

async function personalSend({ caller, input: request }: BrowserSend) {
  // Structural typing permits additional fields. A source would change
  // the fingerprint from a send to a reply.
  const input = browserSendRequest.parse(request);
  return {
    ...input,
    commandId: await byOwner({ operation: "send", caller, input }),
    sender: { kind: "person" as const, person: caller.id },
    sentWith: "browser_session" as const,
    readsSessions: true,
  };
}

/** The directory verified the person. The ordinary send decision checks authority and the target. */
export async function sendFromBrowser(
  host: SendHost,
  call: BrowserSend & { readonly context: CallContext },
): Promise<Result<SentMessage, SendError>> {
  return sendMessage(host, { context: call.context, command: await personalSend(call), browserSend: true });
}

export async function readSendOutcome(
  host: Pick<Host, "storage">,
  call: BrowserSend,
): Promise<SendOutcome | undefined> {
  return storedSendOutcome(host, await personalSend(call));
}

/** Private read for the browser. The caller is the person the directory verified. */
export async function readReplyOutcome(
  host: Pick<Host, "storage">,
  { caller, input }: { readonly caller: PersonCaller; readonly input: ReplyRequest },
): Promise<ReplyOutcome | undefined> {
  return storedReplyOutcome(host, {
    ...input,
    commandId: await byOwner({ operation: "reply", caller, input }),
    sender: { kind: "person", person: caller.id },
  });
}

/** The directory verified the person. Use the ordinary reply scope and atomic decision. */
export async function replyFromBrowser(
  host: SendHost,
  {
    caller,
    input,
    context,
  }: { readonly caller: PersonCaller; readonly input: ReplyRequest; readonly context: CallContext },
): Promise<Result<SentMessage, ReplyError>> {
  return replyMessage(host, {
    context,
    command: {
      ...input,
      commandId: await byOwner({ operation: "reply", caller, input }),
      sender: { kind: "person", person: caller.id },
      sentWith: "browser_session",
      readsSessions: true,
    },
  });
}

/** Send and reply have the same caller, command scope, session checks and answer. */
function messageRoute<I extends SendRequest | ReplyRequest, E extends ReplyError | InvalidLimit>(
  input: z.ZodType<I>,
  operation: (
    host: Host,
    call: {
      readonly command: I & Pick<SendMessage, "sender" | "sentWith" | "readsSessions">;
      readonly context: CallContext;
    },
  ) => Promise<Result<SentMessage, E>>,
): Route<CallerRefusal | E | MessageSenderEarlierSession> {
  return route({
    caller: PERSON_OR_SESSION,
    input,
    command: byOwner,
    run: async (host, call): Promise<Result<SentMessage, E | MessageSenderEarlierSession>> => {
      const { caller, context } = call;
      const command = {
        ...call.input,
        commandId: await byOwner(call),
        readsSessions: call.readsSessions,
        sender: senderOf(caller),
        ...(caller.kind === "person" && caller.verifiedWith !== undefined ? { sentWith: caller.verifiedWith } : {}),
      };
      const sent = await operation(host, { command, context });
      if (
        sent.ok ||
        (sent.error.code !== "message_sender_not_current" && sent.error.code !== "mailbox_session_not_current") ||
        caller.kind !== "position"
      )
        return sent;
      // Refused for this session only if a later binding came after its token
      // was checked, and bindings never go back, so a session still current
      // was given an earlier session's stored refusal: it must not be told to stop.
      return (await standingOf(host, caller)) === "current" ? err({ code: "message_sender_earlier_session" }) : sent;
    },
    answer: (sent: SentMessage) => ({
      ...(sent.closedAt === undefined ? {} : { closedAt: sent.closedAt }),
      message: sent.message,
      deliveries: sent.deliveries,
      ...(sent.collectBy === undefined ? {} : { collectBy: sent.collectBy }),
    }),
  });
}

function senderOf(caller: PersonCaller | SessionCaller): MessageSender {
  switch (caller.kind) {
    case "person":
      return { kind: "person", person: caller.id };
    case "position":
      return caller;
    default:
      return unreachable(caller);
  }
}

// --- receive ------------------------------------------------------------------

/** The longest wait a receive may ask for, in milliseconds: five minutes. */
export const RECEIVE_WAIT_MAX = 300_000;

/**
 * Receive the mail in the caller's mailbox after the cursor `after`: 0 the
 * first time, then the `next` the last receive returned. The caller is a
 * person, a position's session, or a position's listener with its mailbox
 * token. `wait`, in milliseconds, is the longest the host may hold the call
 * when there is no mail; absent or 0, the answer comes at once. A person's
 * receive never waits, since a person is never notified: it is answered at
 * once whatever it asks.
 */
export type ReceiveRequest = {
  readonly topology: TopologyName;
  readonly after: number;
  readonly wait?: number;
};

export const receiveRequest: z.ZodType<ReceiveRequest> = z.strictObject({
  topology: idOf(topologyName),
  // An integer a number holds exactly, which `receiveMail` requires.
  after: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  wait: z.int().min(0).max(RECEIVE_WAIT_MAX).exactOptional(),
});

/**
 * What a receive returns: a notice of each delivery after the cursor and,
 * for a request that reads returns, each return, at most 100 together, and
 * the cursor to receive from next. A request that does not read returns gets
 * no `returns` key.
 */
export type ReceivedAnswer = {
  readonly notices: readonly MailNoticeAnswer[];
  readonly returns?: readonly MailEntryAnswer[];
  readonly next: number;
};

export const receivedAnswer: z.ZodType<ReceivedAnswer> = answerObject({
  notices: z.array(mailNoticeAnswer),
  returns: z.array(mailEntryAnswer).exactOptional(),
  next: z.int(),
});

const receiveRoute: Route<ReceiverRefusal | ReceiveError> = route({
  caller: RECEIVER,
  input: receiveRequest,
  run: async (host, { caller, input, context, readsCharter, readsReturns, readsMulticast }) => {
    const returns = readsReturns ? "given" : "passed_over";
    const received = await receiveMail(host, {
      request: { topology: input.topology, caller: receiverOf(caller), after: input.after, returns },
      context,
    });
    if (!received.ok) return received;
    const told = await toldOfCharter(host, caller);
    // A session told its charter changed is answered at once, so it hears it
    // before any mail, but only when its client reads the header: one that
    // does not never fetches the charter, and would never be held again.
    const empty = received.value.notices.length === 0 && received.value.returns.length === 0;
    const wait =
      empty && !(told && readsCharter) ? waitFor({ caller, asked: input.wait ?? 0, now: context.now }) : undefined;
    return ok({
      received: {
        ...received.value,
        notices: compatibleNotices(await countedNotices(host, received.value.notices, readsMulticast), readsCharter),
      },
      returns,
      told,
      ...(wait === undefined ? {} : { wait }),
    });
  },
  answer: ({
    received,
    returns,
  }: {
    readonly received: ReceivedMail;
    readonly returns: ReturnsRead;
    readonly told: boolean;
    readonly wait?: MailWait;
  }) => ({
    notices: received.notices,
    // Only a request that reads returns is given the key, as #259 has it.
    ...(returns === "given" ? { returns: received.returns } : {}),
    next: received.next,
  }),
  wait: ({ wait }) => wait,
  charterChanged: ({ told }) => told,
});

/** Whether a position's session or listener is told its charter changed; a person holds no charter. */
function toldOfCharter(
  host: Pick<Host, "storage">,
  caller: PersonCaller | SessionCaller | ListenerCaller,
): Promise<boolean> {
  if (caller.kind === "person") return Promise.resolve(false);
  return host.storage.transaction((tx) => charterChanged(tx, caller));
}

function receiverOf(caller: PersonCaller | SessionCaller | ListenerCaller): ReceiveCaller {
  switch (caller.kind) {
    case "person":
      return { kind: "person", person: caller.id };
    case "position":
      return caller;
    case "mailbox_token":
      return { kind: "mailbox_token", position: caller.position, generation: caller.generation };
    default:
      return unreachable(caller);
  }
}

/**
 * The wait for an empty receive: the one asked for, by a position's session
 * or listener, and for a listener no longer than its token is valid, so a
 * hold does not outlast the token. None for a person, who
 * is never notified, nor for a wait of 0.
 */
function waitFor(waiting: {
  readonly caller: PersonCaller | SessionCaller | ListenerCaller;
  readonly asked: number;
  readonly now: Instant;
}): MailWait | undefined {
  const { caller, asked, now } = waiting;
  let longest: number;
  switch (caller.kind) {
    case "person":
      return undefined;
    case "position":
      longest = asked;
      break;
    case "mailbox_token":
      longest = Math.min(asked, caller.validUntil - now);
      break;
    default:
      return unreachable(caller);
  }
  if (longest <= 0) return undefined;
  const made = duration(longest);
  if (!made.ok) throw new Error(`A wait of ${longest} milliseconds is not a duration: ${made.error.code}`);
  return { position: caller.position, longest: made.value };
}

// --- fetch --------------------------------------------------------------------

/** Fetch the message of one delivery in the caller's mailbox. The caller is a person or a position's session. */
export type FetchRequest = { readonly topology: TopologyName; readonly delivery: DeliveryId };

export const fetchRequest: z.ZodType<FetchRequest> = z.strictObject({
  topology: idOf(topologyName),
  delivery: idOf(deliveryId),
});

/** An authority stamp, as a fetch answers it: what the send relied on. */
export type StampAnswer =
  | {
      readonly actedAs: "position";
      readonly topology: string;
      readonly topologyVersion: number;
      readonly membership: { readonly role: string; readonly team: string };
      readonly grantKind: string;
    }
  | {
      readonly actedAs: "person";
      readonly topology: string;
      readonly topologyVersion: number;
      readonly person: string;
      readonly role: string;
      readonly grantKind: string;
    };

/**
 * A message as its recipient fetches it: its kind, sender, stamp, reference
 * when it has one, and the body as text. A position sender's `key` is in it
 * only for a request that reads names, by `politburo-names: reads`, since a
 * CLI up to 0.5.0 reads it with a strict schema. `to` is in it only for a
 * message sent to one session of the caller's position, and only for a
 * request that reads such mail, by `politburo-sessions: reads`, for the same
 * reason: it names the session's generation, and says the message goes back
 * to its sender if that session ends before it is done with it (#360).
 */
export type FetchedAnswer = {
  readonly collectBy?: number;
  readonly otherRecipients?: number;
  readonly kind: string;
  readonly sender:
    | { readonly kind: "position"; readonly position: string; readonly generation: number; readonly key?: string }
    | { readonly kind: "person"; readonly person: string };
  readonly to?: { readonly kind: "session"; readonly generation: number };
  readonly stamp: StampAnswer;
  readonly reference?: string;
  readonly body: string;
};

export const fetchedAnswer: z.ZodType<FetchedAnswer> = answerObject({
  collectBy: z.int().exactOptional(),
  otherRecipients: z.int().positive().exactOptional(),
  kind: z.string(),
  sender: z.discriminatedUnion("kind", [
    answerObject({
      kind: z.literal("position"),
      position: z.string(),
      generation: z.int(),
      key: z.string().exactOptional(),
    }),
    answerObject({ kind: z.literal("person"), person: z.string() }),
  ]),
  stamp: z.discriminatedUnion("actedAs", [
    answerObject({
      actedAs: z.literal("position"),
      topology: z.string(),
      topologyVersion: z.int(),
      membership: roleInTeam,
      grantKind: z.string(),
    }),
    answerObject({
      actedAs: z.literal("person"),
      topology: z.string(),
      topologyVersion: z.int(),
      person: z.string(),
      role: z.string(),
      grantKind: z.string(),
    }),
  ]),
  reference: z.string().exactOptional(),
  body: z.string(),
  to: answerObject({ kind: z.literal("session"), generation: z.int().min(1) }).exactOptional(),
});

const fetchRoute: Route<CallerRefusal | HandOverError> = route({
  caller: PERSON_OR_SESSION,
  input: fetchRequest,
  run: (host, { caller, input, context, readsNames, readsSessions, readsMulticast, readsCharter }) =>
    fetchMessage(host, {
      readsDeadline: readsCharter,
      readsMulticast,
      request: { ...input, caller: mailboxCallerOf(caller) },
      context,
      names: readsNames ? "given" : "passed_over",
      sessions: readsSessions ? "given" : "passed_over",
    }),
  answer: ({ senderKey, sender, forSession, ...fetched }: FetchedMessage): FetchedAnswer => ({
    ...fetched,
    sender: senderKey === undefined || sender.kind !== "position" ? sender : { ...sender, key: senderKey },
    ...(forSession === undefined ? {} : { to: { kind: "session", generation: forSession } }),
  }),
});

// --- fetch_return ----------------------------------------------------------

/** Fetch one return in the caller's mailbox, as its sender. The caller is a person or a position's session. */
export type FetchReturnRequest = FetchRequest;

export const fetchReturnRequest: z.ZodType<FetchReturnRequest> = fetchRequest;

/**
 * A returned message as its sender fetches it: the delivery and message, the
 * recipient position whose mailbox it left, by a drain's end, an apply that
 * retired the position with no session, or a later session's binding, its kind, its reference
 * when it has one, when it was sent, when and why it came back, and the
 * body as text.
 *
 * `generation` and `taken` are for a message sent to one session of the
 * recipient's position (#360): the session's generation, and whether it had
 * acked receipt before the message came back, given together, and an
 * answer with one alone does not read. They are given only to a request
 * carrying `politburo-sessions: reads`, which the CLI sent from before any
 * server gave them, so it was released first (26 Dec 2026, #360 part 5).
 */
export type FetchedReturnAnswer = {
  readonly delivery: string;
  readonly message: string;
  readonly recipient: string;
  readonly generation?: number;
  readonly kind: string;
  readonly reference?: string;
  readonly sentAt: number;
  readonly returnedAt: number;
  readonly reason: string;
  readonly taken?: boolean;
  readonly body: string;
};

export const fetchedReturnAnswer: z.ZodType<FetchedReturnAnswer> = answerObject({
  delivery: z.string(),
  message: z.string(),
  recipient: z.string(),
  generation: z.int().min(1).exactOptional(),
  kind: z.string(),
  reference: z.string().exactOptional(),
  sentAt: z.int(),
  returnedAt: z.int(),
  reason: z.string(),
  taken: z.boolean().exactOptional(),
  body: z.string(),
}).refine((returned) => (returned.generation === undefined) === (returned.taken === undefined), {
  // One without the other would print a line about the session with no word
  // of its receipt, or of its receipt with no word of which session it was.
  message: "generation and taken are given together or not at all",
  path: ["taken"],
});

const fetchReturnRoute: Route<CallerRefusal | HandOverError> = route({
  caller: PERSON_OR_SESSION,
  input: fetchReturnRequest,
  run: (host, { caller, input, readsSessions }) =>
    fetchReturn(host, {
      request: { ...input, caller: mailboxCallerOf(caller) },
      sessions: readsSessions ? "given" : "passed_over",
    }),
  answer: ({ session, ...fetched }: ReturnedMessage): FetchedReturnAnswer => ({ ...fetched, ...session }),
});

// --- list_returns ----------------------------------------------------------

/** List the returns in the caller's mailbox after a cursor, as their sender. The caller is a person or a position's session. */
export type ListReturnsRequest = { readonly topology: TopologyName; readonly after: number };

export const listReturnsRequest: z.ZodType<ListReturnsRequest> = z.strictObject({
  topology: idOf(topologyName),
  // An integer a number holds exactly, which `listReturns` requires.
  after: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/**
 * A page of returns, at most 100, the cursor of the last, to list the next
 * page from, and whether one more follows. Nothing is handed over, so the
 * answer has no notices.
 */
export type ListedReturnsAnswer = {
  readonly returns: readonly MailEntryAnswer[];
  readonly next: number;
  readonly more: boolean;
};

export const listedReturnsAnswer: z.ZodType<ListedReturnsAnswer> = answerObject({
  returns: z.array(mailEntryAnswer),
  next: z.int(),
  more: z.boolean(),
});

const listReturnsRoute: Route<CallerRefusal | ReceiveError> = route({
  caller: PERSON_OR_SESSION,
  input: listReturnsRequest,
  run: (host, { caller, input }) => listReturns(host, { request: { ...input, caller: mailboxCallerOf(caller) } }),
  answer: (page: ReturnsPage): ListedReturnsAnswer => page,
});

// --- list_unacked --------------------------------------------------------------

/**
 * List the notices the calling session was given and has not acked receipt
 * of (#523): the cursors after `after` and no later than `through`, the
 * cursor its listener had reached. The caller is a position's session or
 * its listener.
 */
export type ListUnackedRequest = { readonly topology: TopologyName; readonly after: number; readonly through: number };

export const listUnackedRequest: z.ZodType<ListUnackedRequest> = z
  .strictObject({
    topology: idOf(topologyName),
    // Integers a number holds exactly, which `listUnacked` requires.
    after: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    through: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .superRefine((request, context) => {
    if (request.through < request.after) {
      context.addIssue({ code: "custom", path: ["through"], message: "A page ends no earlier than it starts" });
    }
  });

/**
 * A page of notices not acked, oldest first, at most 100, the cursor of the
 * last, to list the next page from, and whether one more follows by
 * `through`. Nothing is handed over.
 */
export type ListedUnackedAnswer = {
  readonly notices: readonly MailNoticeAnswer[];
  readonly next: number;
  readonly more: boolean;
};

export const listedUnackedAnswer: z.ZodType<ListedUnackedAnswer> = answerObject({
  notices: z.array(mailNoticeAnswer),
  next: z.int(),
  more: z.boolean(),
});

const listUnackedRoute: Route<ReceiverRefusal | ReceiveError> = route({
  caller: SESSION_OR_LISTENER,
  input: listUnackedRequest,
  run: async (host, { caller, input, readsMulticast, readsCharter, context }) => {
    const page = await listUnacked(host, {
      now: context.now,
      request: { ...input, caller: { kind: "position", position: caller.position, generation: caller.generation } },
    });
    if (!page.ok) return page;
    return ok({
      ...page.value,
      notices: compatibleNotices(await countedNotices(host, page.value.notices, readsMulticast), readsCharter),
    });
  },
  answer: (page: UnackedPage): ListedUnackedAnswer => page,
});

// --- list_sent ------------------------------------------------------------------

/**
 * List the mail the calling session sent and where each delivery stands
 * (#348): a page, newest first, from before a cursor or from the newest,
 * optionally only the deliveries still created or handed over, neither
 * acked nor returned; or one delivery by its id. The caller is a position's session; a person keeps no
 * list of its own.
 */
export type ListSentRequest =
  | { readonly topology: TopologyName; readonly delivery: DeliveryId }
  | {
      readonly topology: TopologyName;
      readonly before?: number;
      readonly filter?: "all" | "receipt_not_acked";
    };

// One object with every key but `topology` optional, not a union of the two shapes: a
// union that refuses reports a single issue at its top, so the refusal's
// path would be empty, where one object names the key it refused.
export const listSentRequest: z.ZodType<ListSentRequest> = z
  .strictObject({
    topology: idOf(topologyName),
    delivery: idOf(deliveryId).exactOptional(),
    // A cursor a number holds exactly, which `listSent` requires.
    before: z.int().min(1).max(Number.MAX_SAFE_INTEGER).exactOptional(),
    filter: z.enum(["all", "receipt_not_acked"]).exactOptional(),
  })
  .superRefine((request, context) => {
    if (request.delivery === undefined) return;
    for (const key of ["before", "filter"] as const) {
      if (request[key] !== undefined) {
        context.addIssue({ code: "custom", path: [key], message: "A delivery asked for by its id takes no page" });
      }
    }
  })
  .transform(
    ({ topology, delivery, before, filter }): ListSentRequest =>
      delivery === undefined
        ? {
            topology,
            ...(before === undefined ? {} : { before }),
            ...(filter === undefined ? {} : { filter }),
          }
        : { topology, delivery },
  );

/**
 * A recipient as its sender's list names it: a position by its id, and by
 * its key for a request that reads names, by `politburo-names: reads`, as a
 * fetch gives a sender's; a person by the role the send named alone, as a
 * charter names people (#348).
 */
export type SentRecipientAnswer =
  | { readonly kind: "position"; readonly position: string; readonly key?: string; readonly generation?: number }
  | { readonly kind: "person"; readonly role: string };

/** One delivery as its sender's list gives it, with the reason it came back when it did. */
export type SentDeliveryAnswer = {
  readonly collectBy?: number;
  readonly delivery: string;
  readonly message: string;
  readonly cursor: number;
  readonly kind: string;
  readonly recipient: SentRecipientAnswer;
  readonly reference?: string;
  readonly state: string;
  readonly reason?: string;
};

/**
 * A page of a session's sent mail, at most 20 deliveries, newest first; the
 * cursor of the last, to pass as `before` for the next page, when any is
 * given; and whether one more follows.
 */
export type ListedSentAnswer = {
  readonly sent: readonly SentDeliveryAnswer[];
  readonly next?: number;
  readonly more: boolean;
};

/**
 * A sent delivery's recipient as the list names it. Mail for one session is
 * listed as its position's, with the session's generation beside it, not as
 * a kind of its own: no CLI that reads the list with a strict schema was
 * released, and a CLI from #205 passes over a key it does not know where it
 * would refuse a kind (26 Dec 2026, #360 part 5).
 */
function sentRecipient(entry: Pick<SentListed, "recipient" | "recipientKey">): SentRecipientAnswer {
  const { recipient } = entry;
  switch (recipient.kind) {
    case "position":
    case "session":
      return {
        kind: "position",
        position: recipient.position,
        ...(entry.recipientKey === undefined ? {} : { key: entry.recipientKey }),
        ...(recipient.kind === "session" ? { generation: recipient.generation } : {}),
      };
    case "person":
      return { kind: "person", role: recipient.role };
    default:
      return unreachable(recipient);
  }
}

const sentRecipientAnswer = z.discriminatedUnion("kind", [
  answerObject({
    kind: z.literal("position"),
    position: z.string(),
    key: z.string().exactOptional(),
    generation: z.int().min(1).exactOptional(),
  }),
  answerObject({ kind: z.literal("person"), role: z.string() }),
]);

export const listedSentAnswer: z.ZodType<ListedSentAnswer> = answerObject({
  sent: z.array(
    answerObject({
      collectBy: z.int().exactOptional(),
      delivery: z.string(),
      message: z.string(),
      cursor: z.int(),
      kind: z.string(),
      recipient: sentRecipientAnswer,
      reference: z.string().exactOptional(),
      state: z.string(),
      reason: z.string().exactOptional(),
    }),
  ),
  next: z.int().exactOptional(),
  more: z.boolean(),
});

const listSentRoute: Route<CallerRefusal | ListSentError> = route({
  caller: SESSION,
  input: listSentRequest,
  run: (host, { caller, input, readsNames }) =>
    listSent(host, {
      names: readsNames ? "given" : "passed_over",
      request: {
        topology: input.topology,
        caller,
        select:
          "delivery" in input
            ? { kind: "delivery", delivery: input.delivery }
            : {
                kind: "page",
                ...(input.before === undefined ? {} : { before: input.before }),
                filter: input.filter ?? "all",
              },
      },
    }),
  answer: (list: SentList): ListedSentAnswer => ({
    sent: list.sent.map((entry) => ({
      delivery: entry.delivery,
      ...(entry.collectBy === undefined ? {} : { collectBy: entry.collectBy }),
      message: entry.message,
      cursor: entry.cursor,
      kind: entry.kind,
      recipient: sentRecipient(entry),
      ...(entry.reference === undefined ? {} : { reference: entry.reference }),
      state: entry.state,
      ...(entry.state === "returned" ? { reason: entry.reason } : {}),
    })),
    ...(list.next === undefined ? {} : { next: list.next }),
    more: list.more,
  }),
});

// --- fetch_sent -----------------------------------------------------------

export type FetchSentRequest = { readonly topology: TopologyName; readonly message: MessageId };
export const fetchSentRequest: z.ZodType<FetchSentRequest> = z.strictObject({
  topology: idOf(topologyName),
  message: idOf(messageId),
});

export type FetchedSentAnswer = {
  readonly message: string;
  readonly to: FetchedSent["to"];
  readonly kind: string;
  readonly reference?: string;
  readonly deliveries: readonly ({
    readonly delivery: string;
    readonly recipient: SentRecipientAnswer;
    readonly collectBy?: number;
  } & (
    | { readonly state: "created" | "handed_over" | "receipt_acked" | "done" }
    | { readonly state: "returned"; readonly reason: string; readonly taken: boolean }
  ))[];
};

const sentCopy = { delivery: z.string(), recipient: sentRecipientAnswer };
export const fetchedSentAnswer: z.ZodType<FetchedSentAnswer> = answerObject({
  message: z.string(),
  kind: z.string(),
  reference: z.string().exactOptional(),
  to: z.union([
    storedAddressee,
    answerObject({ kind: z.literal("team"), team: storedTeamPath }),
    answerObject({ kind: z.literal("group"), group: storedGroupKey }),
    answerObject({ kind: z.literal("selection") }),
  ]),
  deliveries: z
    .array(
      z.discriminatedUnion("state", [
        answerObject({ ...sentCopy, state: z.enum(["created", "handed_over"]), collectBy: z.int().exactOptional() }),
        answerObject({ ...sentCopy, state: z.enum(["receipt_acked", "done"]) }),
        answerObject({ ...sentCopy, state: z.literal("returned"), reason: z.string(), taken: z.boolean() }),
      ]),
    )
    .min(1),
});

const fetchSentRoute: Route<CallerRefusal | ListSentError> = route({
  caller: PERSON_OR_SESSION,
  input: fetchSentRequest,
  run: (host, { caller, input, readsNames, readsCharter }) =>
    fetchSent(host, {
      readsDeadline: readsCharter,
      request: { ...input, caller: mailboxCallerOf(caller) },
      names: readsNames ? "given" : "passed_over",
    }),
  answer: ({ deliveries, ...message }: FetchedSent): FetchedSentAnswer => ({
    ...message,
    deliveries: deliveries.map((entry) => ({
      delivery: entry.delivery,
      ...(entry.collectBy === undefined ? {} : { collectBy: entry.collectBy }),
      recipient: sentRecipient(entry),
      ...(entry.state === "returned"
        ? { state: entry.state, reason: entry.reason, taken: entry.taken }
        : { state: entry.state }),
    })),
  }),
});

function mailboxCallerOf(caller: PersonCaller | SessionCaller): MailboxCaller {
  switch (caller.kind) {
    case "person":
      return { kind: "person", person: caller.id };
    case "position":
      return caller;
    default:
      return unreachable(caller);
  }
}

// --- ack_receipt and ack_processing -------------------------------------------

/** Ack that the caller has the message of one delivery in its mailbox. */
export type AckReceiptRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly delivery: DeliveryId;
};

export const ackReceiptRequest: z.ZodType<AckReceiptRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  delivery: idOf(deliveryId),
});

/**
 * Ack that the recipient is done with one delivery's message. The CLI names
 * an outcome, today's as well as one from before #296, which is accepted and
 * goes no further than the stored command id it scopes, `finished` standing
 * in when none is named: a retry finds its stored answer, and the same id
 * with another outcome is judged afresh, refused as
 * `delivery_processing_already_acked` when the ack first sent under the id
 * was recorded, and recorded when that one was refused and this one is
 * accepted. The core records no outcome.
 */
export type AckProcessingRequest = AckReceiptRequest & { readonly outcome?: ProcessingOutcome };

export const ackProcessingRequest: z.ZodType<AckProcessingRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  delivery: idOf(deliveryId),
  outcome: z.enum(PROCESSING_OUTCOMES).exactOptional(),
});

/**
 * The part of a processing ack's stored command id where its outcome goes. An
 * ack that names one, as a CLI released before #296 does, is scoped by it as
 * before, so a retry across the deploy finds its stored answer whatever it
 * named; one that names none is scoped as one that named `finished`, the
 * outcome nearly every session sent.
 */
const PROCESSING_ACK_SCOPE = "finished";

/** What an ack answers: nothing but that it was recorded. */
export type AckedAnswer = Readonly<Record<string, never>>;

export const ackedAnswer: z.ZodType<AckedAnswer> = answerObject({});

// The session with its generation, and the delivery: a stored ack is checked against both on a retry.
const receiptAckCommand = ({
  operation,
  caller,
  input,
}: CommandCall<PersonCaller | SessionCaller, AckReceiptRequest>): Promise<CommandId> =>
  storedCommandId({ operation, owner: sessionOwnerOf(caller), given: input.commandId, about: [input.delivery] });

const ackReceiptRoute: Route<CallerRefusal | ReceiptAckError> = route({
  caller: PERSON_OR_SESSION,
  input: ackReceiptRequest,
  command: receiptAckCommand,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const { commandId: _given, ...named } = input;
    const stored = await receiptAckCommand(call);
    return ackReceipt(host, { command: { commandId: stored, ...named, caller: mailboxCallerOf(caller) }, context });
  },
  answer: () => ({}),
});

// The outcome scopes the id and goes no further: the core records none (#296).
const processingAckCommand = ({
  operation,
  caller,
  input,
}: CommandCall<PersonCaller | SessionCaller, AckProcessingRequest>): Promise<CommandId> =>
  storedCommandId({
    operation,
    owner: sessionOwnerOf(caller),
    given: input.commandId,
    about: [input.delivery, input.outcome ?? PROCESSING_ACK_SCOPE],
  });

const ackProcessingRoute: Route<CallerRefusal | ProcessingAckError> = route({
  caller: PERSON_OR_SESSION,
  input: ackProcessingRequest,
  command: processingAckCommand,
  run: async (host, call) => {
    const { caller, input, context } = call;
    const { commandId: _given, outcome: _outcome, ...named } = input;
    const stored = await processingAckCommand(call);
    return ackProcessing(host, { command: { commandId: stored, ...named, caller: mailboxCallerOf(caller) }, context });
  },
  answer: () => ({}),
});

// --- issue_mailbox_token ------------------------------------------------------

/** Issue a new mailbox token to the calling session, as its listener re-arms. The body is an empty object. */
export type IssueMailboxTokenRequest = Readonly<Record<string, never>>;

export const issueMailboxTokenRequest: z.ZodType<IssueMailboxTokenRequest> = z.strictObject({});

/** A mailbox token: its text, for the session's listener and nowhere else, and the last instant it is accepted. */
export type IssuedMailboxTokenAnswer = { readonly text: string; readonly validUntil: number };

export const issuedMailboxTokenAnswer: z.ZodType<IssuedMailboxTokenAnswer> = answerObject({
  text: z.string(),
  validUntil: z.int(),
});

const issueMailboxTokenRoute: Route<CallerRefusal> = route({
  caller: SESSION,
  input: issueMailboxTokenRequest,
  // The rule checked the session token; the token is signed for the session it proved.
  run: async (host, { caller, context }) => ok(await mailboxTokenFor(host, { session: caller, now: context.now })),
  answer: (token: MailboxToken) => ({ text: token.text.reveal(), validUntil: token.validUntil }),
});

// --- heartbeat ----------------------------------------------------------------

/**
 * Tell the control plane the calling session is alive, when it has nothing
 * else to say. The body is an empty object, and there is no command id: a
 * heartbeat changes no model, and repeating it is harmless.
 */
export type HeartbeatRequest = Readonly<Record<string, never>>;

export const heartbeatRequest: z.ZodType<HeartbeatRequest> = z.strictObject({});

/** What a heartbeat answers: nothing but that it was heard. */
export type HeartbeatAnswer = Readonly<Record<string, never>>;

export const heartbeatAnswer: z.ZodType<HeartbeatAnswer> = answerObject({});

const heartbeatRoute: Route<CallerRefusal> = route({
  caller: SESSION,
  input: heartbeatRequest,
  // The rule recorded the contact when it accepted the session token, as it
  // does for every route a session calls; a heartbeat does nothing more but
  // tell the session whether its charter changed.
  run: async (host, { caller }) => ok({ told: await toldOfCharter(host, caller) }),
  answer: () => ({}),
  charterChanged: ({ told }) => told,
});

// --- fetch_charter ------------------------------------------------------------

/**
 * Fetch the calling session's charter at the topology version its position is
 * at, which the log records as handed over. A command, since it writes: a
 * retry under the same command id gives the same charter, whatever has
 * applied since.
 */
export type FetchCharterRequest = { readonly commandId: CommandId };

export const fetchCharterRequest: z.ZodType<FetchCharterRequest> = z.strictObject({ commandId: givenCommandId });

/** The charter handed over: the topology version it was built at, and one charter per membership. */
export type FetchedCharterAnswer = {
  readonly handoverSequence?: number;
  readonly version: number;
  readonly charters: readonly CharterAnswer[];
};

export const fetchedCharterAnswer: z.ZodType<FetchedCharterAnswer> = answerObject({
  handoverSequence: z.int().positive().exactOptional(),
  version: z.int(),
  charters: z.array(charterAnswer),
});

const fetchCharterRoute: Route<CallerRefusal | CharterRefusal> = route({
  caller: SESSION,
  input: fetchCharterRequest,
  run: async (host, { operation, caller, input, context, readsHandover }) => {
    // Scoped to the session with its generation, which a stored handover is checked against on a retry.
    const stored = await storedCommandId({ operation, owner: sessionOwnerOf(caller), given: input.commandId });
    const command = { commandId: stored, position: caller.position, generation: caller.generation };
    const fetched = await fetchCharter(host, { command, context });
    if (!fetched.ok) return fetched;
    const { version, charters, handoverSequence } = fetched.value;
    return ok({ version, charters, ...(readsHandover ? { handoverSequence } : {}) });
  },
  answer: (fetched: FetchedCharterAnswer) => fetched,
});

export type ExportedTopology = { readonly version: number; readonly document: GroupDocument };
export const exportedTopologyAnswer: z.ZodType<ExportedTopology> = z.strictObject({
  version: z.int().positive(),
  document: storedGroupDocument,
});

/** Check the current management binding in the same snapshot as the applied file. */
export async function exportTopology(
  host: Pick<Host, "storage">,
  request: { readonly topology: TopologyName; readonly person: string },
): Promise<Result<ExportedTopology, { readonly code: "caller_not_allowed" }>> {
  return host.storage.transaction(async (tx) => {
    const { topology, person } = request;
    const { model: bindings } = await load(tx, RoleBindings, topology);
    if (!bindings.mayManage(person)) return err({ code: "caller_not_allowed" } as const);
    const { model: applied } = await load(tx, Topology, topology);
    const current = applied.at(applied.version);
    if (!current) return err({ code: "caller_not_allowed" } as const);
    return ok({ version: applied.version, document: current.document });
  });
}

const exportTopologyRoute: Route<CallerRefusal> = route({
  caller: PERSON,
  input: z.strictObject({ topology: idOf(topologyName) }),
  run: (host, { caller, input }) => exportTopology(host, { person: caller.id, topology: input.topology }),
  answer: (value: ExportedTopology) => value,
});

// --- plan_topology ------------------------------------------------------------

/**
 * Plan applying a topology document over the topology's current version:
 * every change it makes, what it would reach, and the hash an apply may name.
 * The caller is a person, whom the operation judges an owner or not. A read:
 * no command id.
 */
export type PlanTopologyRequest = {
  readonly topology: TopologyName;
  readonly document: unknown;
  /** The keys removed the apply would terminate, as the apply takes them (#259). */
  readonly terminate?: Termination;
  /** The drain limit the apply would give, as the apply takes it, which the hash covers (#297). */
  readonly drainLimit?: Duration;
};

export const planTopologyRequest: z.ZodType<PlanTopologyRequest> = z.strictObject({
  topology: idOf(topologyName),
  document: givenDocument,
  terminate: givenTermination.exactOptional(),
  drainLimit: givenMinuteLimit.exactOptional(),
});

type GroupAnswer = { readonly key: string; readonly role: string; readonly ceiling: number };
type PlannedGroupAnswer = GroupAnswer & {
  readonly open?: number;
  readonly change: "added" | "kept" | "changed" | "removed";
};
const groupAnswer = answerObject({ key: z.string(), role: z.string(), ceiling: z.int().positive() });
const plannedGroupAnswer = groupAnswer.extend({
  open: z.int().nonnegative().exactOptional(),
  change: z.enum(["added", "kept", "changed", "removed"]),
});

/** A plan as the boundary answers it: keys, never ids. */
export type TopologyPlanAnswer = {
  readonly groups?: readonly PlannedGroupAnswer[];
  readonly topology: string;
  readonly baseVersion: number;
  readonly hash: string;
  /**
   * Each change, with the key it names when it names one, and whether an
   * apply would take it. A server from before marks (#203) gives no mark, so
   * a client reads a change without one as not known, rather than refusing
   * the whole plan; this server always gives one.
   */
  readonly changes: readonly {
    readonly change: TopologyChange["change"];
    readonly key?: string;
    readonly mark?: ChangeMark;
    /**
     * For a change of limits, each setting that differs, where it is and what
     * it is there before and after (#381, step 4). A server from #381's step 3
     * gives a change of limits with none, so a client words it without them.
     */
    readonly settings?: readonly PlannedLimitSetting[];
  }[];
  readonly consequences: {
    readonly positions: readonly {
      readonly key: string;
      readonly fate: PlannedFate;
      readonly bound: boolean;
      /**
       * How many of its deliveries are open. The key keeps the word it was
       * released under, since every released CLI requires it: one up to
       * 0.5.0 reads this answer with a strict schema, and a later one passes
       * over a key it does not know but still requires this one.
       */
      readonly outstanding: number;
      /**
       * How many of its open deliveries no session collected, given for
       * every position: for one the apply removes, the mail that goes back
       * to its senders once it retires (#326); a position kept returns
       * nothing, whatever its count. Sent only to a client that reads the
       * charter header, as `ending` is: a server from before #326 gives
       * none, so a client words what goes back without a number.
       */
      readonly uncollected?: number;
      /**
       * For a position removed, whether the apply would leave it to drain or
       * terminate it, and when its session was last heard from (#259). Sent
       * only to a client that reads the charter header, as `draining` is.
       */
      readonly ending?: RemovalEnding;
      readonly lastHeardAt?: number;
    }[];
    readonly olderCharters: readonly { readonly key: string; readonly generation: number }[];
    /**
     * The directives that no grant of the new version covers, which still
     * stand, by message id and the positions' keys, never the body. The
     * sender is judged in the role it sent under and the recipient where the
     * new version places it, and the file may remove a grant or only move
     * the recipient, so a listed directive is no proof that a grant is
     * removed. A server from before #206 gives none, so a client reads the
     * list as not known when it is absent; this server always gives one.
     */
    readonly standingDirectives?: readonly {
      readonly message: string;
      readonly sender: { readonly key: string };
      readonly recipient: { readonly key: string };
      readonly sentAt: number;
    }[];
    /**
     * Each position of the topology that drains, with when it began. A
     * server from before #257 gives none, and this one gives it only to a
     * client that says it reads the charter header, so a client reads the
     * list as not known when it is absent.
     */
    readonly draining?: readonly { readonly key: string; readonly since: number }[];
  };
};

/** One limit's setting that a plan's change of limits lists, as `LimitSettingChange` holds it. */
export type PlannedLimitSetting = {
  readonly place: { readonly kind: "topology" } | { readonly kind: "team"; readonly team: string };
  readonly limit: LimitName;
  readonly before: PlannedLimitStanding;
  readonly after: PlannedLimitStanding;
};

/** What a limit is at a place, and what gives it, as `LimitStanding` holds it. */
export type PlannedLimitStanding =
  | { readonly kind: "set"; readonly value: LimitValue }
  | { readonly kind: "team"; readonly team: string; readonly value: LimitValue }
  | { readonly kind: "topology"; readonly value: LimitValue }
  | { readonly kind: "default"; readonly value: number };

const limitValueAnswer = z.union([z.int().min(1), z.literal("none")]);

const plannedLimitStanding: z.ZodType<PlannedLimitStanding> = z.discriminatedUnion("kind", [
  answerObject({ kind: z.literal("set"), value: limitValueAnswer }),
  answerObject({ kind: z.literal("team"), team: z.string(), value: limitValueAnswer }),
  answerObject({ kind: z.literal("topology"), value: limitValueAnswer }),
  answerObject({ kind: z.literal("default"), value: z.int().min(1) }),
]);

const plannedLimitSetting: z.ZodType<PlannedLimitSetting> = answerObject({
  place: z.discriminatedUnion("kind", [
    answerObject({ kind: z.literal("topology") }),
    answerObject({ kind: z.literal("team"), team: z.string() }),
  ]),
  limit: z.enum(LIMIT_NAMES),
  before: plannedLimitStanding,
  after: plannedLimitStanding,
});

/** Every change a plan lists, a `Record` so the compiler finds one missing. */
const CHANGES: Readonly<Record<TopologyChange["change"], TopologyChange["change"]>> = {
  position_added: "position_added",
  position_removed: "position_removed",
  position_role_changed: "position_role_changed",
  teams: "teams",
  memberships: "memberships",
  roles: "roles",
  limits: "limits",
};

/** Every mark a plan gives a change, a `Record` so the compiler finds one missing. */
const MARKS: Readonly<Record<ChangeMark, ChangeMark>> = { taken: "taken", refused: "refused" };

/** Every fate a plan gives a position, a `Record` so the compiler finds one missing. */
const FATES: Readonly<Record<PlannedFate, PlannedFate>> = { kept: "kept", removed: "removed" };

/** Every ending a plan gives a position removed. */
const ENDINGS: Readonly<Record<RemovalEnding, RemovalEnding>> = { drain: "drain", terminate: "terminate" };

export const topologyPlanAnswer: z.ZodType<TopologyPlanAnswer> = answerObject({
  groups: z.array(plannedGroupAnswer).exactOptional(),
  topology: z.string(),
  baseVersion: z.int(),
  hash: z.string(),
  changes: z.array(
    answerObject({
      change: z.enum(CHANGES),
      key: z.string().exactOptional(),
      mark: z.enum(MARKS).exactOptional(),
      settings: z.array(plannedLimitSetting).exactOptional(),
    }),
  ),
  consequences: answerObject({
    positions: z.array(
      answerObject({
        key: z.string(),
        fate: z.enum(FATES),
        bound: z.boolean(),
        outstanding: z.int().min(0),
        uncollected: z.int().min(0).exactOptional(),
        ending: z.enum(ENDINGS).exactOptional(),
        lastHeardAt: z.int().exactOptional(),
      }),
    ),
    olderCharters: z.array(answerObject({ key: z.string(), generation: z.int() })),
    standingDirectives: z
      .array(
        answerObject({
          message: z.string(),
          sender: answerObject({ key: z.string() }),
          recipient: answerObject({ key: z.string() }),
          sentAt: z.int(),
        }),
      )
      .exactOptional(),
    draining: z.array(answerObject({ key: z.string(), since: z.int() })).exactOptional(),
  }),
});

const planTopologyRoute: Route<CallerRefusal | TopologyPlanError> = route({
  caller: PERSON,
  input: planTopologyRequest,
  run: async (host, { caller, input, readsCharter, readsLimits, context }) => {
    const request = {
      topology: input.topology,
      caller,
      document: input.document,
      ...(input.terminate === undefined ? {} : { terminate: input.terminate }),
      ...(input.drainLimit === undefined ? {} : { drainLimit: input.drainLimit }),
    };
    const planned = await planTopology(host, { request, now: context.now });
    // A change of limits came after every released CLI, up to 0.19.0, which read
    // each change with a closed list and would refuse the whole plan: it goes
    // only to a client whose request says it reads it.
    const plan = !planned.ok || readsLimits ? planned : ok(withoutLimitsChange(planned.value));
    // `draining`, and a position's `uncollected`, `ending` and
    // `lastHeardAt`, came after the released CLIs up to 0.5.0, which read
    // this answer with a strict schema and would refuse the keys: they go
    // only to a client whose request says it reads the charter header, as
    // the owners' list's `drainingSince` does.
    return !plan.ok || readsCharter ? plan : ok(asReleasedPlan(plan.value));
  },
  answer: (plan: TopologyPlan | ReleasedPlan): TopologyPlanAnswer => plan,
});

/** A plan without its change of limits, as a client that does not read that change is given it. */
function withoutLimitsChange(plan: TopologyPlan): TopologyPlan {
  return { ...plan, changes: plan.changes.filter((each) => each.change !== "limits") };
}

/** A plan as the released CLIs up to 0.5.0 read it: without the positions that drain, how each removed one ends, or what it has not collected. */
type ReleasedPlan = Omit<TopologyPlan, "consequences"> & {
  readonly consequences: Omit<TopologyPlan["consequences"], "draining" | "positions"> & {
    readonly positions: readonly ReleasedPosition[];
  };
};

type ReleasedPosition = Pick<PlannedPosition, "key" | "fate" | "bound" | "outstanding">;

function asReleasedPlan({ groups: _groups, ...plan }: TopologyPlan): ReleasedPlan {
  const { draining: _draining, positions, ...consequences } = plan.consequences;
  return {
    ...plan,
    consequences: {
      ...consequences,
      positions: positions.map(({ key, fate, bound, outstanding }) => ({ key, fate, bound, outstanding })),
    },
  };
}

// --- list_positions -----------------------------------------------------------

/**
 * List a topology's positions, each with its binding and presence, from the
 * cursor `after`: 0 the first time, then the `next` the last page returned,
 * while `more` is true. The caller is a person, whom the operation judges an
 * owner of the topology or not, or a session of the topology, which is given
 * its own position and those it may direct or message, each with how it may
 * address it. A read: no command id.
 */
export type ListPositionsRequest = { readonly topology: TopologyName; readonly after: number };

export const listPositionsRequest: z.ZodType<ListPositionsRequest> = z.strictObject({
  topology: idOf(topologyName),
  // An integer a number holds exactly, which `listPositions` requires.
  after: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/** One position as {@link ListedPositionsAnswer} carries it. */
export type ListedPositionAnswer = {
  readonly id: string;
  readonly key: string;
  readonly team: string;
  readonly role: string;
  /** The generation of its current binding; absent while no session is bound. */
  readonly generation?: number;
  /** When it began to drain, in milliseconds since the epoch; absent while it does not. */
  readonly drainingSince?: number;
  /** The last instant of its drain, in milliseconds since the epoch, where the apply gave it a limit; absent otherwise (#297). */
  readonly drainEndsBy?: number;
  /** For a position whose drain ended, the version it retired in; absent for one not retired, and for a session. */
  readonly retiredIn?: number;
  /**
   * The time kept of its current binding's session's last contact, in milliseconds since the epoch; absent when it
   * has made none. A contact moves it only by a minute or more, unless it is a receive that moves the ask kept or
   * it gives a link other than the one kept, either of which moves it by any amount forward, so the session may
   * have been heard from up to a minute later: read
   * presence from `present`, not from this and the window.
   */
  readonly lastHeardAt?: number;
  /** Whether the time kept is within 15 minutes and a minute more of the call's time. */
  readonly present: boolean;
  /** For a session, how it may address the position: `self`, `direct` or `message`; absent for a person. */
  readonly addressing?: Addressing;
  /** For an owner, whether the position's mail is being read; absent for a session. */
  readonly mail?: MailWatchAnswer;
  /**
   * For an owner, the web address the current binding's session last gave, an `https` URL of at most
   * `SESSION_LINK_MAX_LENGTH` characters; absent for a session, and when that session gave none (#309).
   */
  readonly link?: string;
  /**
   * For an owner, how many deliveries the position made to positions in the last 24 hours, as its day's limit
   * counts them; absent for a session (#381, step 4).
   */
  readonly sentInDay?: number;
  /** For an owner, the standing invite the current binding's session joined by; absent for a session, and for any other credential (#490). */
  readonly joinedBy?: string;
};

/** What an owner is shown of a position's mail, times in milliseconds since the epoch. */
export type MailWatchAnswer = {
  /** How many deliveries wait with no receipt ack from the session now bound, handed over or not. */
  readonly unread: number;
  /** On retirement, how many receipts stay unfinished and will never go back to the sender. */
  readonly takenUnfinished?: number;
  /** When the oldest of them was created; absent when none waits. */
  readonly oldestUnreadAt?: number;
  readonly earliestCollectBy?: number;
  /**
   * The time kept of the current binding's listener's last ask for mail, moved only by five minutes or more, so the
   * listener may have asked up to five minutes later; absent when none.
   */
  readonly lastAskedAt?: number;
  /** Whether the ask kept is within 15 minutes and five minutes more of the call's time. */
  readonly listening: boolean;
  /** Whether a lapse stands or mail has waited past the gap with no listener. */
  readonly unattended: boolean;
  /** Older servers omit the reason even when unattended. */
  readonly reason?: MailAttentionReason;
};

/** A page of a topology's positions, at most 100, the cursor to list from next, and whether more follow it. */
export type ListedPositionsAnswer = {
  readonly groups?: readonly GroupAnswer[];
  readonly positions: readonly ListedPositionAnswer[];
  readonly next: number;
  readonly more: boolean;
};

/** Every way a session may address a position, a `Record` so the compiler finds one missing. */
const ADDRESSINGS: Readonly<Record<Addressing, Addressing>> = { self: "self", direct: "direct", message: "message" };

export const listedPositionsAnswer: z.ZodType<ListedPositionsAnswer> = answerObject({
  groups: z.array(groupAnswer).exactOptional(),
  positions: z.array(
    answerObject({
      id: z.string(),
      key: z.string(),
      team: z.string(),
      role: z.string(),
      generation: z.int().exactOptional(),
      drainingSince: z.int().exactOptional(),
      drainEndsBy: z.int().exactOptional(),
      retiredIn: z.int().exactOptional(),
      lastHeardAt: z.int().exactOptional(),
      link: z.string().exactOptional(),
      sentInDay: z.int().min(0).exactOptional(),
      joinedBy: z.string().exactOptional(),
      present: z.boolean(),
      addressing: z.enum(ADDRESSINGS).exactOptional(),
      mail: answerObject({
        unread: z.int().min(0),
        takenUnfinished: z.int().min(0).exactOptional(),
        oldestUnreadAt: z.int().exactOptional(),
        earliestCollectBy: z.int().exactOptional(),
        lastAskedAt: z.int().exactOptional(),
        listening: z.boolean(),
        unattended: z.boolean(),
        reason: z.string().exactOptional(),
      })
        // A count with no oldest time, or a time with no count, says two things
        // at once, and a client would print one of them.
        .refine((mail) => (mail.unread === 0) === (mail.oldestUnreadAt === undefined), {
          message: "unread and oldestUnreadAt disagree",
        })
        // A later server can explain an existing warning in a new way.
        // Keep the warning without passing an unknown reason on to the CLI.
        .transform(
          ({ reason, ...mail }): MailWatchAnswer =>
            reason === "lapse" || reason === "unread_without_listener" ? { ...mail, reason } : mail,
        )
        .exactOptional(),
    }),
  ),
  next: z.int(),
  more: z.boolean(),
});

const listPositionsRoute: Route<CallerRefusal | PositionListError> = route({
  caller: PERSON_OR_SESSION,
  input: listPositionsRequest,
  run: async (host, { caller, input, context, readsCharter }) => {
    const list = await listPositions(host, {
      request: { topology: input.topology, caller, after: input.after },
      context,
    });
    // `mail`, `drainingSince`, `drainEndsBy`, `retiredIn`, `link`, `sentInDay` and `joinedBy` came after the released CLIs
    // up to 0.5.0, which read this answer with a strict schema and would refuse
    // any of them: they go only to a client whose request says it reads the
    // charter header, as every CLI from #205 does, and which passes over a
    // key it does not know. The released CLI is shown a retired row as a
    // position with no session, which it is; leaving the row out instead
    // would make a page's `next` a row it was not given.
    if (!list.ok || readsCharter) return list;
    const { groups: _groups, ...page } = list.value;
    return ok({ ...page, positions: page.positions.map(asReleased) });
  },
  answer: (list: PositionList): ListedPositionsAnswer => list,
});

/** A listed position with only the keys the released CLIs up to 0.5.0 read: without its mail, its drain, its retirement, its session's link, its day's count or its standing invite. */
function asReleased(position: PositionList["positions"][number]): PositionList["positions"][number] {
  const {
    mail: _mail,
    drainingSince: _drainingSince,
    drainEndsBy: _drainEndsBy,
    retiredIn: _retiredIn,
    link: _link,
    sentInDay: _sentInDay,
    joinedBy: _joinedBy,
    ...rest
  } = position;
  return rest;
}

// --- hand_over, end_session and end_drain --------------------------------------------------

/**
 * The calling group or draining session declares that it has handed
 * over, which retires the position (23 Dec 2026, #258). Its tokens then stop
 * by that state, as `session_position_retired`, at their next call: a
 * session that runs the command again after its answer was lost meets that
 * stop, which its client reads as done.
 */
export type HandOverRequest = { readonly commandId: CommandId };

export const handOverRequest: z.ZodType<HandOverRequest> = z.strictObject({ commandId: givenCommandId });

/** What a hand-over answers: the version the position retired in. */
export type HandedOverAnswer = { readonly retiredIn: number };

export const handedOverAnswer: z.ZodType<HandedOverAnswer> = answerObject({ retiredIn: z.int() });

const handOverRoute: Route<CallerRefusal | HandOverRefusal> = route({
  caller: SESSION,
  input: handOverRequest,
  run: async (host, { operation, caller, input, context }) => {
    // Scoped to the session with its generation, which a stored hand-over is checked against on a retry.
    const stored = await storedCommandId({ operation, owner: sessionOwnerOf(caller), given: input.commandId });
    const command = { commandId: stored, position: caller.position, generation: caller.generation };
    return handOver(host, { command, context });
  },
  answer: (handed: HandedOver) => ({ retiredIn: handed.retiredIn }),
  // The drain is over once this answers, so the answer does not tell the session to hand over again.
  endsDrain: true,
});

/**
 * An owner of the topology ends the drain of one of its positions, whatever
 * its session has done, which retires the position (23 Dec 2026, #258).
 */
export type EndDrainRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly position: PositionId;
};

export const endDrainRequest: z.ZodType<EndDrainRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  position: idOf(positionId),
});

/** The position whose drain the command ended, read from its stored event, and the version it retired in. */
export type DrainEndedAnswer = { readonly position: string; readonly retiredIn: number };

export const drainEndedAnswer: z.ZodType<DrainEndedAnswer> = answerObject({
  position: z.string(),
  retiredIn: z.int(),
});

// The person and the position: `endDrain` throws when a stored outcome is for another. The topology too, since
// the owner is judged against it, so an id reused for another topology is judged again, not replayed.
const endDrainCommand = ({
  operation,
  caller,
  input,
}: CommandCall<PersonCaller, EndDrainRequest>): Promise<CommandId> =>
  storedCommandId({
    operation,
    owner: ownerOf(caller),
    given: input.commandId,
    about: [input.topology, input.position],
  });

function endingRoute(end: typeof endDrain): Route<CallerRefusal | EndDrainRefusal> {
  return route({
    caller: PERSON,
    input: endDrainRequest,
    command: endDrainCommand,
    run: async (host, call) => {
      const { caller, input, context } = call;
      const { commandId: _given, ...named } = input;
      const stored = await endDrainCommand(call);
      return end(host, { command: { commandId: stored, ...named, endedBy: caller }, context });
    },
    answer: (ended: DrainEnded) => ({ position: ended.position, retiredIn: ended.retiredIn }),
  });
}

// --- closing a workspace ----------------------------------------------------

/**
 * The deployment's owner closes the workspace, or opens it again (#455, part
 * 2). The command id alone is given; the owner is the caller.
 */
export type WorkspaceClosingRequest = { readonly commandId: CommandId };

export const workspaceClosingRequest: z.ZodType<WorkspaceClosingRequest> = z.strictObject({
  commandId: givenCommandId,
});

/** When the workspace was closed. */
export type WorkspaceClosedAnswer = { readonly closedAt: number };

export const workspaceClosedAnswer: z.ZodType<WorkspaceClosedAnswer> = answerObject({ closedAt: z.int() });

/**
 * When the workspace was opened again, and each topology the opening gave to
 * the deployment's owner under its id, a retry's included, as the owners ruled on PR #478 (27
 * Dec 2026), in place of PR #464's `openedAt` alone. Nothing on the server
 * asks a session the closing stopped for a new code, since the opening
 * unbinds nothing and every token still checks; only the stop a released
 * CLI keeps stands in its way, which `workspace open` tells the owner. A
 * server from before the ruling sends no `takeOvers`. A refusal as open
 * already names the takeovers that call made, in its own `takeOvers`.
 */
export type WorkspaceOpenedAnswer = {
  readonly openedAt: number;
  readonly takeOvers?: readonly TakeOverAnswer[];
};

export const workspaceOpenedAnswer: z.ZodType<WorkspaceOpenedAnswer> = answerObject({
  openedAt: z.int(),
  takeOvers: z.array(takeOverAnswer).exactOptional(),
});

// The workspace is the only thing either is about, and the owner is its caller.
const workspaceClosingCommand = ({
  operation,
  caller,
  input,
}: CommandCall<PersonCaller, WorkspaceClosingRequest>): Promise<CommandId> =>
  storedCommandId({ operation, owner: ownerOf(caller), given: input.commandId });

const closeWorkspaceRoute: Route<CallerRefusal | WorkspaceClosingError> = route({
  caller: DEPLOYMENT_OWNER,
  input: workspaceClosingRequest,
  command: workspaceClosingCommand,
  run: async (host, call) =>
    closeTheWorkspace(host, {
      command: { commandId: await workspaceClosingCommand(call), closedBy: recordedPerson(call.caller) },
      context: call.context,
    }),
  answer: (closed: WorkspaceClosedAt) => ({ closedAt: closed.closedAt }),
});

const openWorkspaceRoute: Route<CallerRefusal | WorkspaceOpeningRefusal> = route({
  caller: DEPLOYMENT_OWNER,
  input: workspaceClosingRequest,
  command: workspaceClosingCommand,
  run: async (host, call) =>
    openTheWorkspace(host, {
      command: { commandId: await workspaceClosingCommand(call), openedBy: recordedPerson(call.caller) },
      context: call.context,
    }),
  answer: (opened: WorkspaceOpenedAt) => ({ openedAt: opened.openedAt, takeOvers: opened.takeOvers }),
});

/**
 * The deployment's owner asks what a close would stop (#455, part 3): every
 * topology's positions from the cursor `after`, 0 the first time. A read, for
 * the caller `close_workspace` takes and no other, so anyone else is answered
 * as a close answers them.
 */
export type WorkspacePositionsRequest = { readonly after: number };

export const workspacePositionsRequest: z.ZodType<WorkspacePositionsRequest> = z.strictObject({
  // An integer a number holds exactly, which `listWorkspacePositions` requires.
  after: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/** One position as {@link WorkspacePositionsAnswer} carries it. */
export type WorkspacePositionAnswer = {
  readonly topology: string;
  readonly id: string;
  readonly key: string;
  readonly team: string;
  readonly role: string;
  /** The generation of the position's current binding; absent while no session is bound. */
  readonly generation?: number;
  /** When the current binding's session was last heard from; absent when never. */
  readonly lastHeardAt?: number;
  readonly present: boolean;
  /** When the position began to drain; absent while it does not. */
  readonly drainingSince?: number;
  /** The last instant of its drain, where the apply gave it a limit; absent otherwise. */
  readonly drainEndsBy?: number;
};

/** A page of the workspace's positions, at most 100, the cursor to list from next, and whether more follow it. */
export type WorkspacePositionsAnswer = {
  readonly positions: readonly WorkspacePositionAnswer[];
  readonly next: number;
  readonly more: boolean;
};

export const workspacePositionsAnswer: z.ZodType<WorkspacePositionsAnswer> = answerObject({
  positions: z.array(
    answerObject({
      topology: z.string(),
      id: z.string(),
      key: z.string(),
      team: z.string(),
      role: z.string(),
      generation: z.int().exactOptional(),
      lastHeardAt: z.int().exactOptional(),
      drainingSince: z.int().exactOptional(),
      drainEndsBy: z.int().exactOptional(),
      present: z.boolean(),
    }),
  ),
  next: z.int(),
  more: z.boolean(),
});

const workspacePositionsRoute: Route<CallerRefusal> = route({
  caller: DEPLOYMENT_OWNER,
  input: workspacePositionsRequest,
  run: async (host, { input, context }) => ok(await listWorkspacePositions(host, { after: input.after, context })),
  answer: (positions: WorkspacePositions): WorkspacePositionsAnswer => positions,
});

// A person as an event keeps them: kind and id alone, never the standing the host gave the call.
function recordedPerson(caller: PersonCaller): RecordedPerson {
  return { kind: "person", id: caller.id };
}

// --- the table --------------------------------------------------------------

/**
 * Every operation the boundary serves, by name. A route's name is its path,
 * `/v1/<name>`, and scopes the command ids it stores. Each row's type names
 * every refusal it can give, which the table of statuses must cover.
 */
export type Operations = {
  readonly apply_topology: Route<CallerRefusal | ApplyRefusal>;
  readonly export_topology: Route<CallerRefusal>;
  readonly plan_topology: Route<CallerRefusal | TopologyPlanError>;
  readonly issue_enrolment_code: Route<CallerRefusal | EnrolmentCodeError>;
  readonly issue_role_invite: Route<CallerRefusal | RoleInviteIssueError>;
  readonly issue_standing_invite: Route<CallerRefusal | StandingInviteIssueError>;
  readonly list_standing_invites: Route<CallerRefusal | StandingInviteListError>;
  readonly revoke_standing_invite: Route<CallerRefusal | RevokeStandingInviteRefusalAnswer>;
  readonly report_in: Route<ReportInError | WorkspaceClosedRefusal>;
  readonly bind_role: Route<CallerRefusal | RoleBindingsError>;
  readonly unbind_role: Route<CallerRefusal | RoleBindingsError>;
  readonly reply: Route<CallerRefusal | ReplyError | MessageSenderEarlierSession>;
  readonly send: Route<CallerRefusal | SendError | MessageSenderEarlierSession | InvalidLimit>;
  readonly receive: Route<ReceiverRefusal | ReceiveError>;
  readonly fetch: Route<CallerRefusal | HandOverError>;
  readonly fetch_return: Route<CallerRefusal | HandOverError>;
  readonly list_returns: Route<CallerRefusal | ReceiveError>;
  readonly list_unacked: Route<ReceiverRefusal | ReceiveError>;
  readonly fetch_sent: Route<CallerRefusal | ListSentError>;
  readonly list_sent: Route<CallerRefusal | ListSentError>;
  readonly ack_receipt: Route<CallerRefusal | ReceiptAckError>;
  readonly ack_processing: Route<CallerRefusal | ProcessingAckError>;
  readonly issue_mailbox_token: Route<CallerRefusal>;
  readonly heartbeat: Route<CallerRefusal>;
  readonly fetch_charter: Route<CallerRefusal | CharterRefusal>;
  readonly list_positions: Route<CallerRefusal | PositionListError>;
  readonly hand_over: Route<CallerRefusal | HandOverRefusal>;
  readonly end_drain: Route<CallerRefusal | EndDrainRefusal>;
  readonly end_session: Route<CallerRefusal | EndDrainRefusal>;
  readonly close_workspace: Route<CallerRefusal | WorkspaceClosingError>;
  readonly open_workspace: Route<CallerRefusal | WorkspaceOpeningRefusal>;
  readonly workspace_positions: Route<CallerRefusal>;
};

export type OperationName = keyof Operations;

export const OPERATIONS: Operations = {
  apply_topology: applyTopologyRoute,
  export_topology: exportTopologyRoute,
  plan_topology: planTopologyRoute,
  issue_enrolment_code: issueEnrolmentCodeRoute,
  issue_role_invite: issueRoleInviteRoute,
  issue_standing_invite: issueStandingInviteRoute,
  list_standing_invites: listStandingInvitesRoute,
  revoke_standing_invite: revokeStandingInviteRoute,
  report_in: reportInRoute,
  bind_role: bindRoleRoute,
  unbind_role: unbindRoleRoute,
  send: sendRoute,
  reply: replyRoute,
  receive: receiveRoute,
  fetch: fetchRoute,
  fetch_return: fetchReturnRoute,
  list_returns: listReturnsRoute,
  list_unacked: listUnackedRoute,
  fetch_sent: fetchSentRoute,
  list_sent: listSentRoute,
  ack_receipt: ackReceiptRoute,
  ack_processing: ackProcessingRoute,
  issue_mailbox_token: issueMailboxTokenRoute,
  heartbeat: heartbeatRoute,
  fetch_charter: fetchCharterRoute,
  list_positions: listPositionsRoute,
  hand_over: handOverRoute,
  end_drain: endingRoute(endDrain),
  end_session: endingRoute(endSession),
  close_workspace: closeWorkspaceRoute,
  open_workspace: openWorkspaceRoute,
  workspace_positions: workspacePositionsRoute,
};

/**
 * What each route does with the token of a session whose position drains (23
 * Dec 2026, #257). A draining session may only do what lets it hand over:
 * receive its own mail, under its session token or its listener's; read
 * and ack it, fetch its returns and list the mail it sent, under its session
 * token; renew the
 * listener's token, since receiving is all that token is good for; send its
 * heartbeat; fetch its charter, at the version it keeps; list the positions
 * it may inform; send, which the send itself judges, an inform to a
 * supervisor alone; and declare its hand-over, which ends the drain. Every
 * other route a session's token
 * can reach is refused as `position_draining` by its caller rule, before the
 * operation runs, a person's routes included, whose rule refuses any other
 * session as `caller_not_allowed`. Report-in reads no token. A new route must
 * be classed here before it compiles.
 */
export const DRAINING_SESSION_CALLS: { readonly [Name in OperationName]: DrainingSessionCall } = {
  apply_topology: "refused",
  export_topology: "refused",
  plan_topology: "refused",
  issue_enrolment_code: "refused",
  issue_role_invite: "refused",
  issue_standing_invite: "refused",
  list_standing_invites: "refused",
  revoke_standing_invite: "refused",
  report_in: "reads_no_token",
  bind_role: "refused",
  unbind_role: "refused",
  send: "allowed",
  reply: "allowed",
  receive: "allowed",
  fetch: "allowed",
  fetch_return: "allowed",
  list_returns: "allowed",
  list_unacked: "allowed",
  fetch_sent: "allowed",
  list_sent: "allowed",
  ack_receipt: "allowed",
  ack_processing: "allowed",
  issue_mailbox_token: "allowed",
  heartbeat: "allowed",
  fetch_charter: "allowed",
  list_positions: "allowed",
  hand_over: "allowed",
  end_drain: "refused",
  end_session: "refused",
  close_workspace: "refused",
  open_workspace: "refused",
  workspace_positions: "refused",
};

/** Every refusal any operation in the table can give, the route's own included. */
export type OperationRefusal = {
  readonly [Name in OperationName]: Awaited<ReturnType<Operations[Name]["serve"]>> extends infer R
    ? R extends { readonly ok: false; readonly error: infer E }
      ? E
      : never
    : never;
}[OperationName];
