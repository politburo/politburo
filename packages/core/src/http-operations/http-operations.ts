import { z } from "zod";
import { claimedSubject } from "../credential/credential.ts";
import type { EnrolmentCodeError, IssuedEnrolmentCode } from "../enrolment-code/enrolment-code.ts";
import { issueEnrolmentCode } from "../enrolment-code/enrolment-code-handlers.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import { type CommandId, commandId, type StoredEvent } from "../event/event.ts";
import { handle } from "../handler/handler.ts";
import {
  type CallerRefusal,
  CREDENTIAL_IN_BODY,
  ownerOf,
  PERSON,
  storedCommandId,
} from "../http-caller/http-caller.ts";
import { type Route, route } from "../http-route/http-route.ts";
import { ID_MAX_LENGTH, type Id, type IdConstructor } from "../id/id.ts";
import { parseEvent } from "../model/model.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { type ReportedIn, type ReportInError, reportIn } from "../report-in/report-in.ts";
import { err, type Result } from "../result/result.ts";
import { Secret } from "../secret/secret.ts";
import { type Duration, duration } from "../time/time.ts";
import { Topology, type TopologyError } from "../topology/topology.ts";
import { applyTopology } from "../topology/topology-handlers.ts";
import { type TopologyName, topologyName } from "../topology-document/topology-names.ts";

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

// --- apply_topology ---------------------------------------------------------

/** Apply a topology document, as JSON. The caller is a person. */
export type ApplyTopologyRequest = {
  readonly commandId: CommandId;
  readonly topology: TopologyName;
  readonly baseVersion: number;
  /** The topology file's parsed form; reading YAML is the client's. */
  readonly document: unknown;
};

export const applyTopologyRequest: z.ZodType<ApplyTopologyRequest> = z.strictObject({
  commandId: givenCommandId,
  topology: idOf(topologyName),
  baseVersion: z.int().min(0),
  // Required, though any JSON value parses: what the document holds is the topology's to judge.
  document: z.custom<unknown>((value) => value !== undefined),
});

/** What an apply made: the version, and each position's key with the id it was given. */
export type AppliedTopologyAnswer = {
  readonly topology: string;
  readonly version: number;
  readonly positions: readonly { readonly key: string; readonly id: string }[];
};

export const appliedTopologyAnswer: z.ZodType<AppliedTopologyAnswer> = z.strictObject({
  topology: z.string(),
  version: z.int(),
  positions: z.array(z.strictObject({ key: z.string(), id: z.string() })),
});

const applyTopologyRoute: Route<CallerRefusal | TopologyError> = route({
  caller: PERSON,
  input: applyTopologyRequest,
  run: async (host, { operation, caller, input, context }) =>
    handle(host.storage, {
      handler: applyTopology,
      command: {
        commandId: await storedCommandId({ operation, owner: ownerOf(caller), given: input.commandId }),
        topology: input.topology,
        baseVersion: input.baseVersion,
        document: input.document,
        appliedBy: caller,
      },
      context,
    }),
  answer: appliedFrom,
});

// The apply's own event comes first in its outcome; the policies' follow it.
function appliedFrom(outcome: readonly StoredEvent[]): AppliedTopologyAnswer {
  const [first] = outcome;
  if (first?.stream.kind !== Topology.streamKind)
    throw new Error("ApplyTopology stored an outcome that does not open with its own event");
  const applied = parseEvent(Topology, first);
  return { topology: applied.stream.id, version: applied.payload.version, positions: applied.payload.positions };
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

export const issuedEnrolmentCodeAnswer: z.ZodType<IssuedEnrolmentCodeAnswer> = z.strictObject({
  id: z.string(),
  position: z.string(),
  expiresAt: z.int(),
  code: z.string(),
});

const issueEnrolmentCodeRoute: Route<CallerRefusal | EnrolmentCodeError> = route({
  caller: PERSON,
  input: issueEnrolmentCodeRequest,
  run: async (host, { operation, caller, input, context }) => {
    const { commandId: given, lifetime, ...named } = input;
    const stored = await storedCommandId({ operation, owner: ownerOf(caller), given });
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

// --- report_in --------------------------------------------------------------

/**
 * The longest text an enrolment code can have: an id, a dot and 64 hex
 * digits. A longer one cannot be a code, and is refused before it is checked.
 */
export const ENROLMENT_CODE_TEXT_MAX: number = ID_MAX_LENGTH + 1 + 64;

/** Report in with an enrolment code's text. There is no caller: the code is the call's credential. */
export type ReportInRequest = { readonly commandId: CommandId; readonly code: Secret<string> };

export const reportInRequest: z.ZodType<ReportInRequest> = z.strictObject({
  commandId: givenCommandId,
  code: z
    .string()
    .max(ENROLMENT_CODE_TEXT_MAX)
    .transform((text) => new Secret(text)),
});

const roleInTeam = z.strictObject({ role: z.string(), team: z.string() });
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
  readonly mail: {
    readonly notices: readonly { readonly delivery: string; readonly message: string; readonly cursor: number }[];
    readonly next: number;
    readonly more: boolean;
  };
};

export const reportedInAnswer: z.ZodType<ReportedInAnswer> = z.strictObject({
  position: z.string(),
  key: z.string(),
  team: z.string(),
  role: z.string(),
  generation: z.int(),
  charters: z.array(
    z.strictObject({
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
    }),
  ),
  token: z.string(),
  mailboxToken: z.strictObject({ text: z.string(), validUntil: z.int() }),
  mail: z.strictObject({
    notices: z.array(z.strictObject({ delivery: z.string(), message: z.string(), cursor: z.int() })),
    next: z.int(),
    more: z.boolean(),
  }),
});

const reportInRoute: Route<ReportInError> = route({
  caller: CREDENTIAL_IN_BODY,
  input: reportInRequest,
  run: async (host, { operation, input, context }): Promise<Result<ReportedIn, ReportInError>> => {
    // The command belongs to the code it presents, named by its id, which is
    // not secret and is the same on a retry. The text is not checked here;
    // report-in checks it before anything is stored. A text with no id to
    // name cannot be a code, and is refused as report-in would refuse it.
    const id = enrolmentCodeId(claimedSubject(input.code) ?? "");
    if (!id.ok) return err({ code: "enrolment_code_invalid" });
    const owner = { kind: "enrolment_code", id: id.value } as const;
    const stored = await storedCommandId({ operation, owner, given: input.commandId });
    return reportIn(host, { command: { commandId: stored, code: input.code }, context });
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

// --- the table --------------------------------------------------------------

/**
 * Every operation the boundary serves, by name. A route's name is its path,
 * `/v1/<name>`, and scopes the command ids it stores. Each row's type names
 * every refusal it can give, which the table of statuses must cover.
 */
export type Operations = {
  readonly apply_topology: Route<CallerRefusal | TopologyError>;
  readonly issue_enrolment_code: Route<CallerRefusal | EnrolmentCodeError>;
  readonly report_in: Route<ReportInError>;
};

export type OperationName = keyof Operations;

export const OPERATIONS: Operations = {
  apply_topology: applyTopologyRoute,
  issue_enrolment_code: issueEnrolmentCodeRoute,
  report_in: reportInRoute,
};

/** Every refusal any operation in the table can give, the route's own included. */
export type OperationRefusal = {
  readonly [Name in OperationName]: Awaited<ReturnType<Operations[Name]["serve"]>> extends infer R
    ? R extends { readonly ok: false; readonly error: infer E }
      ? E
      : never
    : never;
}[OperationName];
