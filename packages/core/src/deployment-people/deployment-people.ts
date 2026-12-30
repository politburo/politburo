import { z } from "zod";
import { commandId } from "../event/event.ts";
import { PERSON_TOKEN_PREFIX } from "../person-token/person-token.ts";
import { type PersonRole, type ReassignReason, storedPersonRoleWithAdmin } from "../role-bindings/role-bindings.ts";

// The deployment's own operations, its owner's people (#462 part 2). They
// belong to no workspace, and the core serves neither: a host serves them at
// `/d/v1/<operation>` to the deployment's owner, as the Cloudflare host's
// Worker does. Their requests and answers are here so the host and the CLI
// read one schema, as they do the core's own operations'.

/** The deployment's own operations, which a host serves at `/d/v1/<operation>`. */
export const DEPLOYMENT_OPERATIONS = [
  "add_person",
  "list_people",
  "preview_removal",
  "remove_person",
  "renew_person",
  "set_allowance",
] as const;

/** One of {@link DEPLOYMENT_OPERATIONS}. */
export type DeploymentOperationName = (typeof DEPLOYMENT_OPERATIONS)[number];

/** Whether a name is one of the deployment's own operations. */
export function isDeploymentOperation(name: string): name is DeploymentOperationName {
  return DEPLOYMENT_OPERATIONS.some((known) => known === name);
}

/** The longest name a person is added under, in characters. */
export const PERSON_NAME_MAX_LENGTH = 100;

// The characters a name may not hold: the controls, the line and paragraph
// separators, and every character Unicode calls ignorable by default, but for
// the bidi marks, the joiners and the two presentation selectors, which
// ordinary names in several scripts need. They are the characters the CLI
// prints escaped, so a name it prints, in a command to run again among other
// places, is the name itself. The characters left alone are an alternation,
// since lint reads a class holding the selectors as a misleading one.
const NOT_IN_A_NAME = /(?!\u061c|[\u200c-\u200f]|\ufe0e|\ufe0f)[\p{Cc}\u2028\u2029\p{Default_Ignorable_Code_Point}]/u;

/**
 * A name shown to the owner and to whoever binds the person: not blank, at
 * most {@link PERSON_NAME_MAX_LENGTH} characters, well formed, and with no
 * control character or character a reader cannot see, so a name printed in a
 * terminal cannot move its cursor or hide what follows it, and prints as it
 * is.
 */
export function isPersonName(name: string): boolean {
  return (
    name.trim().length > 0 &&
    [...name].length <= PERSON_NAME_MAX_LENGTH &&
    name.isWellFormed() &&
    !NOT_IN_A_NAME.test(name)
  );
}

// A person's id as the directory makes one, `p-` and a UUID; read by its shape,
// so a client keeps it whatever else an answer holds.
const personIdText = z.string().regex(/^p-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

// A person token as the host signs one: the prefix, the person, the generation and the code.
const personTokenText = z
  .string()
  .regex(new RegExp(`^${PERSON_TOKEN_PREFIX}\\.p-[0-9a-f-]{36}\\.[1-9][0-9]{0,15}\\.[0-9a-f]{64}$`));

/** The most workspaces the deployment's owner may let one person make (#470). */
export const PERSON_WORKSPACES_MAX = 100;

/** The deployment owner's answer to whether a person's topologies may raise the limits on sending above their defaults (#470). */
export type RaisesLimits = "yes" | "no";

const workspacesAllowed = z.int().min(0).max(PERSON_WORKSPACES_MAX);
const raisesLimitsText = z.enum(["yes", "no"]);

export type AddPersonRequest = {
  readonly name: string;
  readonly commandId: string;
  readonly workspaces?: number;
  readonly raisesLimits?: RaisesLimits;
};

/**
 * `add_person`'s request: the name to add the person under, the command's
 * id, which makes a retry give back the same person, and what the person is
 * allowed (#470 part 4): how many workspaces they may make, 0 where absent,
 * and whether their topologies may raise the limits, no where absent. A
 * retry under the same id with another allowance is `command_id_reused`.
 */
export const addPersonRequest: z.ZodType<AddPersonRequest> = z.strictObject({
  name: z.string().refine(isPersonName),
  commandId: z.string().refine((text) => commandId(text).ok),
  workspaces: workspacesAllowed.exactOptional(),
  raisesLimits: raisesLimitsText.exactOptional(),
});

export type SetAllowanceRequest = {
  readonly person: string;
  readonly commandId: string;
  readonly workspaces?: number;
  readonly raisesLimits?: RaisesLimits;
};

/**
 * `set_allowance`'s request (#470 part 4): the person, the command's id,
 * which keeps the change's outcome so a late retry undoes no later change,
 * and the number of workspaces, whether their topologies may raise the
 * limits, or both; what is absent stays as it is.
 */
export const setAllowanceRequest: z.ZodType<SetAllowanceRequest> = z
  .strictObject({
    person: personIdText,
    commandId: z.string().refine((text) => commandId(text).ok),
    workspaces: workspacesAllowed.exactOptional(),
    raisesLimits: raisesLimitsText.exactOptional(),
  })
  .refine((request) => request.workspaces !== undefined || request.raisesLimits !== undefined);

export type AllowanceAnswer = {
  readonly person: string;
  readonly name: string;
  readonly workspaces: number;
  readonly raisesLimits: RaisesLimits;
};

/**
 * `set_allowance`'s answer: the person, the name the directory keeps, and
 * their allowance as it now is, which a retry under the same id gives back
 * as it is then.
 */
export const allowanceAnswer: z.ZodType<AllowanceAnswer> = z.object({
  person: personIdText,
  name: z.string(),
  workspaces: workspacesAllowed,
  raisesLimits: raisesLimitsText,
});

export type RenewPersonRequest = { readonly person: string; readonly commandId: string };

/**
 * `renew_person`'s request (#462 part 3): the person whose token to renew,
 * and the command's id, which makes a retry give back the token the first
 * call made rather than renew a second time.
 */
export const renewPersonRequest: z.ZodType<RenewPersonRequest> = z.strictObject({
  person: personIdText,
  commandId: z.string().refine((text) => commandId(text).ok),
});

export type ListPeopleRequest = Readonly<Record<string, never>>;

/** `list_people`'s request, which names nothing. */
export const listPeopleRequest: z.ZodType<ListPeopleRequest> = z.strictObject({});

export type AddedPersonAnswer = { readonly person: string; readonly name: string; readonly token: string };

/**
 * `add_person`'s answer: the person's id, the name they were added under, and
 * their token, which nothing keeps: this answer shows it, and only the same
 * command id, sent again with the same name, shows it again. Read like the core's answers, passing over a key it does not know.
 */
export const addedPersonAnswer: z.ZodType<AddedPersonAnswer> = z.object({
  person: personIdText,
  name: z.string(),
  token: personTokenText,
});

/**
 * `renew_person`'s answer, of the same shape as `add_person`'s: the person,
 * the name the directory keeps, and their new token, which nothing keeps.
 */
export const renewedPersonAnswer: z.ZodType<AddedPersonAnswer> = addedPersonAnswer;

/**
 * A person as `list_people` shows them. A host from before #470 part 4 sends
 * no allowance, which a client reads as one it was not told.
 */
export type ListedPersonAnswer = {
  readonly person: string;
  readonly name: string;
  readonly removed: boolean;
  readonly workspaces?: number;
  readonly raisesLimits?: RaisesLimits;
};

export type WorkspaceUsageAnswer = { readonly positionsHeard: number; readonly writtenInDay: number };

/**
 * A workspace someone other than the owner made, as `list_people` shows it:
 * its maker, whether it is open, and, where it answered in time, its count of
 * positions heard from and how many events its log took in the day before. Never its
 * topologies' names.
 */
export type ListedWorkspaceAnswer = {
  readonly workspace: string;
  readonly maker: string;
  readonly opened: boolean;
  readonly usage?: WorkspaceUsageAnswer;
};

export type ListedPeopleAnswer = {
  readonly people: readonly ListedPersonAnswer[];
  readonly workspaces: readonly ListedWorkspaceAnswer[];
  /** Present when the host asked fewer workspaces than it holds: how many it asked, of how many. */
  readonly stoppedShort?: { readonly asked: number; readonly of: number };
};

const count = z.int().nonnegative();

/** `list_people`'s answer. */
export const listedPeopleAnswer: z.ZodType<ListedPeopleAnswer> = z.object({
  people: z.array(
    z.object({
      person: personIdText,
      name: z.string(),
      removed: z.boolean(),
      workspaces: workspacesAllowed.exactOptional(),
      raisesLimits: raisesLimitsText.exactOptional(),
    }),
  ),
  workspaces: z.array(
    z.object({
      workspace: z.string(),
      maker: personIdText,
      opened: z.boolean(),
      usage: z.object({ positionsHeard: count, writtenInDay: count }).exactOptional(),
    }),
  ),
  stoppedShort: z.object({ asked: count, of: count }).exactOptional(),
});

export type PreviewRemovalRequest = { readonly person: string; readonly after?: string };

/**
 * `preview_removal`'s request: the person whose removal the owner weighs
 * (#462 part 4), and, past the first page, the workspace the last page's
 * answer named as `next`, so this page asks those after it.
 */
export const previewRemovalRequest: z.ZodType<PreviewRemovalRequest> = z.strictObject({
  person: personIdText,
  after: z.string().min(1).exactOptional(),
});

export type RemovePersonRequest = { readonly person: string; readonly commandId: string; readonly after?: string };

/**
 * `remove_person`'s request: the person to remove, the command's id and,
 * past the first page, the workspace the last page named as `next`.
 * Removal is safe to send again without the id, since a person marked
 * removed stays so and each takeover is made once, so the id scopes
 * nothing yet; it is carried as every command's is.
 */
export const removePersonRequest: z.ZodType<RemovePersonRequest> = z.strictObject({
  person: personIdText,
  commandId: z.string().refine((text) => commandId(text).ok),
  after: z.string().min(1).exactOptional(),
});

/** A topology whose binding the deployment's owner takes: from whom, and why that owner no longer counts. */
export type TakeOverAnswer = { readonly topology: string; readonly from: string; readonly reason: ReassignReason };

/** A takeover as an answer gives it: a removal's, and an opening's since the owners' ruling on PR #478. */
export const takeOverAnswer: z.ZodType<TakeOverAnswer> = z.object({
  topology: z.string(),
  from: z.string(),
  reason: z.enum(["removed", "unknown"]),
});

/**
 * A workspace that answered, with each takeover it judged or made, none
 * where nothing moves or where it closes; and, where the removal closes it
 * or would (#470 part 3), `closes`, with how many of its positions have a
 * session bound now that was heard from in the last day. A server from
 * before part 3 never sends `closes`.
 */
export type WorkspaceTakeOversAnswer = {
  readonly workspace: string;
  readonly takeOvers: readonly TakeOverAnswer[];
  readonly closes?: { readonly positionsHeard: number };
  /** Only a preview from a server with #553 names the bindings left behind. */
  readonly bindingsLeft?: readonly {
    readonly topology: string;
    readonly role: PersonRole;
    readonly owners: readonly string[];
  }[];
};

/**
 * `preview_removal`'s and `remove_person`'s answer: the person, by the name
 * the directory keeps; each workspace that answered in time, with the
 * topologies whose binding the deployment's owner would take or took; and
 * each that did not, which a removal sent again asks once more. One page
 * asks a bounded number of workspaces in order of name; where more come
 * after it, `next` names the last it asked, and the page after is asked
 * with that name as `after`.
 */
export type RemovalAnswer = {
  readonly person: string;
  readonly name: string;
  readonly workspaces: readonly WorkspaceTakeOversAnswer[];
  readonly unanswered: readonly string[];
  readonly next?: string;
};

/** `preview_removal`'s and `remove_person`'s answer. */
export const removalAnswer: z.ZodType<RemovalAnswer> = z.object({
  person: personIdText,
  name: z.string(),
  workspaces: z.array(
    z.object({
      workspace: z.string(),
      takeOvers: z.array(takeOverAnswer),
      closes: z.object({ positionsHeard: count }).exactOptional(),
      bindingsLeft: z
        .array(z.object({ topology: z.string(), role: storedPersonRoleWithAdmin, owners: z.array(z.string()) }))
        .exactOptional(),
    }),
  ),
  unanswered: z.array(z.string()),
  next: z.string().min(1).exactOptional(),
});
