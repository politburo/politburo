import {
  type AddedPersonAnswer,
  type AllowanceAnswer,
  addPersonRequest,
  holdsStandingInvite,
  isDeploymentOperation,
  type ListedPeopleAnswer,
  type ListedWorkspaceAnswer,
  listPeopleRequest,
  previewRemovalRequest,
  REQUEST_BODY_MAX_BYTES,
  type RemovalAnswer,
  removePersonRequest,
  renewPersonRequest,
  SESSION_LINK_HEADER,
  Secret,
  setAllowanceRequest,
  standingInviteField,
  unreachable,
  type WorkspaceMaker,
  type WorkspaceRemoval,
  type WorkspaceTakeOversAnswer,
} from "@politburo/core";
import { askDirectory } from "../deployment-identity/deployment-identity.ts";
import { DIRECTORY_MISSING_NOTE } from "../directory-missing/directory-missing.ts";
import {
  DIRECTORY_NAME,
  type DirectoryObject,
  type ListedPerson,
  type ListedWorkspace,
  type RenewedPerson,
  type SetAllowance,
} from "../directory-object/directory-object.ts";
import { logFault, logNotice, routeUnknown } from "../host-answer/host-answer.ts";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { readBody } from "../request-body/request-body.ts";
import type { WorkspaceUsage } from "../workspace-object/workspace-object.ts";

/** How many workspaces `list_people` asks for their usage, and a removal or its preview asks to take over, at most. */
export const USAGE_ASKED_MAX = 50;

/** How long `list_people`, a removal and its preview wait for one workspace's answer, in milliseconds. */
export const USAGE_WAIT_MS = 5_000;

/**
 * Serves the deployment's own operations, the directory's (#462 part 2):
 * `add_person` and `list_people`, and `renew_person` (#462 part 3). Only the deployment's owner reaches them:
 * every other caller, a person's token or none, is answered 404
 * `route_unknown`, as a path the Worker does not serve, so a guest learns
 * nothing of the route. An unknown operation is answered the same, to the
 * owner too. While the owner's set-up is broken, with OWNER_PERSON_ID
 * missing say, every caller under `Owner`, the right token or a wrong one,
 * is answered the logged 500 instead, as a workspace's routes answer it,
 * since the set-up is judged before any token is compared. A deployment with no directory answers the owner 409
 * `directory_missing` with the words the smoke run says: a refusal, not a
 * passing failure, since asking again cannot help until its configuration
 * has the directory, and a client asks again after any 5xx.
 *
 * `add_person` adds a person under the command's id and answers the token
 * their first generation names, once: nothing keeps it, so the same add sent
 * again after a lost answer finds the person the first call made and signs
 * the token again from the generation the directory records, which is the
 * same token while nothing raised it. The token is a `Secret` from signing
 * until it is written into the answer's body, and no log or error holds it.
 *
 * `preview_removal` and `remove_person` (#462 part 4) ask each workspace the
 * directory noted, as `list_people` asks for usage, which topologies the
 * deployment's owner would take or took over: the preview with the person
 * read as removed, and the removal once it has marked them removed, so no
 * token of theirs works from before the first workspace is asked. A
 * workspace that did not answer in time, or could not ask the directory, is
 * named as unanswered; the removal sent again marks nobody twice and asks it
 * once more. Each call asks one page of workspaces in order of name, those
 * after the request's `after`, and names the last it asked as `next` where
 * more remain, so the caller pages through every noted workspace. A person the directory never gave is answered 404
 * `person_unknown`, the deployment's owner included, whom it does not hold.
 *
 * `renew_person` raises the person's generation, so every earlier token reads
 * as nobody, and answers the token the new generation names, as `add_person`
 * does, by the same command id on a retry. A person the directory does not
 * hold is 404 `person_unknown`, one removed 409 `person_removed`, and a
 * command id that renewed another person 409 `command_id_reused`.
 *
 * `set_allowance` (#470 part 4) sets how many workspaces the person may
 * make, whether their topologies may raise the limits, or both, and answers
 * the allowance as it then is; the same command id sent again gives back the
 * allowance as it is now and changes nothing, so a late retry undoes no
 * later change. Its refusals are `renew_person`'s. `add_person` takes the
 * same two, kept with its command id, and a retry sent with another
 * allowance is 409 `command_id_reused`. The allowance is what a person's
 * first apply in a name no topology was applied in is judged by, through
 * the directory's claim of the name (#470 part 5).
 */
export async function serveDeployment(given: {
  readonly request: Request;
  readonly env: Cloudflare.Env;
  readonly operation: string;
}): Promise<Response> {
  const { request, env, operation } = given;
  // Asked as a workspace's routes ask it, not as the host's version is: an
  // owner set-up that cannot be used throws for a request under `Owner`, a
  // fault the Worker logs and answers 500, since the owner, told 404, would
  // look for the fault in their token or URL. That 500 goes to any `Owner`
  // credential, the right token or a wrong one, since the set-up is judged
  // before a token is compared; a `Person` credential or none is nobody.
  const caller = await new OwnerIdentity({
    token: env.OWNER_TOKEN === undefined ? undefined : new Secret(env.OWNER_TOKEN),
    personId: env.OWNER_PERSON_ID,
  }).identify(request);
  if (caller.kind !== "person") return routeUnknown();
  if (!isDeploymentOperation(operation)) return routeUnknown();
  if (request.method !== "POST") return refusal(405, "method_not_allowed", undefined, { allow: "POST" });
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return refusal(415, "request_content_type_unsupported");
  }
  const body = await readJson(request);
  if (body.kind === "refused") return body.response;
  const field = holdsStandingInvite(request.headers.get(SESSION_LINK_HEADER) ?? "")
    ? SESSION_LINK_HEADER
    : standingInviteField(operation, body.value);
  if (field !== undefined) return Response.json({ error: { code: "standing_invite_in_text", field } }, { status: 400 });
  const { DIRECTORY } = env;
  if (DIRECTORY === undefined) return refusal(409, "directory_missing", DIRECTORY_MISSING_NOTE);
  // Each question goes as identity's do: a reset is asked once more of a new
  // stub, and one that is left throws DirectoryUnavailable, which the Worker
  // answers 503 as a notice. Every operation here is safe to ask again.
  const ask = <T>(question: (directory: DurableObjectStub<DirectoryObject>) => Promise<T>): Promise<T> =>
    askDirectory(
      {
        directory: () => DIRECTORY.get(DIRECTORY.idFromName(DIRECTORY_NAME)),
        askingAgain: (first) =>
          logNotice({
            where: "the Worker",
            what: `the deployment's directory was cut off during ${operation}; asking it once more`,
            error: first,
            ending: "plain",
          }),
      },
      question,
    );
  switch (operation) {
    case "add_person": {
      const read = addPersonRequest.safeParse(body.value);
      if (!read.success) return refusal(400, "request_invalid");
      const parsed = read.data;
      // The key first: a deployment with no secret to sign with stores no person whose token it cannot give.
      const key = await PersonTokenKey.derive(deploymentSecretOf(env));
      const workspaces = parsed.workspaces ?? 0;
      const raisesLimits = parsed.raisesLimits ?? "no";
      const added = await ask((directory) =>
        directory.addPerson({ name: parsed.name, workspaces, raisesLimits, commandId: parsed.commandId }),
      );
      // A retry is compared with the allowance its add was sent with, kept beside its id, so an add run again
      // after a `person allow` still finds its person, and one sent with another allowance changes nothing.
      // An add a directory from before #470 part 4 stored kept none, which its answer and its retry both say
      // by giving none: it is given back, as every retry is, since the person was stored.
      const { sentWith } = added;
      if (sentWith !== undefined && (sentWith.workspaces !== workspaces || sentWith.raisesLimits !== raisesLimits)) {
        return refusal(409, "command_id_reused");
      }
      // A retry for a person removed since gives no token: it would read as nobody.
      if (added.removed) return refusal(409, "person_removed");
      const token = await key.sign({ person: added.id, generation: added.generation });
      // The name is the directory's: a retry under the command id with another name finds the first person, by the first name.
      return answered({ person: added.id, name: added.name, token: token.reveal() } satisfies AddedPersonAnswer);
    }
    case "renew_person": {
      const read = renewPersonRequest.safeParse(body.value);
      if (!read.success) return refusal(400, "request_invalid");
      const { person, commandId } = read.data;
      // The key first: a deployment with no secret to sign with ends no token it cannot give one in place of.
      const key = await PersonTokenKey.derive(deploymentSecretOf(env));
      const renewed = await ask<RenewedPerson>((directory) => directory.renewPerson({ person, commandId }));
      if (renewed.kind === "refused") return refusal(renewed.code === "person_unknown" ? 404 : 409, renewed.code);
      const token = await key.sign({ person: renewed.id, generation: renewed.generation });
      return answered({ person: renewed.id, name: renewed.name, token: token.reveal() } satisfies AddedPersonAnswer);
    }
    case "set_allowance": {
      const read = setAllowanceRequest.safeParse(body.value);
      if (!read.success) return refusal(400, "request_invalid");
      const { person, workspaces, raisesLimits, commandId } = read.data;
      const set = await ask<SetAllowance>((directory) =>
        directory.setAllowance({
          person,
          commandId,
          ...(workspaces === undefined ? {} : { workspaces }),
          ...(raisesLimits === undefined ? {} : { raisesLimits }),
        }),
      );
      if (set.kind === "refused") return refusal(set.code === "person_unknown" ? 404 : 409, set.code);
      return answered({ person: set.id, name: set.name, ...set.allowance } satisfies AllowanceAnswer);
    }
    case "list_people": {
      if (!listPeopleRequest.safeParse(body.value).success) return refusal(400, "request_invalid");
      const people = await ask((directory) => directory.people());
      const workspaces = await ask((directory) => directory.othersWorkspaces());
      const asked = workspaces.slice(0, USAGE_ASKED_MAX);
      const now = Date.now();
      const usages = await Promise.all(
        asked.map((workspace) =>
          usageOf({ source: env.WORKSPACE, workspace: workspace.name, now, waitMs: USAGE_WAIT_MS }),
        ),
      );
      return answered({
        people: people.map((person) => ({
          person: person.id,
          name: person.name,
          removed: person.removed,
          ...person.allowance,
        })),
        // Every workspace is named; only the first are asked what they use.
        workspaces: workspaces.map((workspace, index) => listedOf(workspace, usages[index])),
        ...(workspaces.length > asked.length ? { stoppedShort: { asked: asked.length, of: workspaces.length } } : {}),
      } satisfies ListedPeopleAnswer);
    }
    case "preview_removal": {
      const read = previewRemovalRequest.safeParse(body.value);
      if (!read.success) return refusal(400, "request_invalid");
      const { person, after } = read.data;
      const held = (await ask((directory) => directory.people())).find((each) => each.id === person);
      if (held === undefined) return refusal(404, "person_unknown");
      const workspaces = await ask((directory) => directory.notedWorkspaces());
      const made = await madeBy(person, ask);
      return answered(
        await removalOf({
          person: held,
          workspaces,
          ...(after === undefined ? {} : { after }),
          ask: (name) => env.WORKSPACE.getByName(name).previewRemoval({ removing: person, maker: made(name) }),
        }),
      );
    }
    case "remove_person": {
      const read = removePersonRequest.safeParse(body.value);
      if (!read.success) return refusal(400, "request_invalid");
      // Marked removed first: from here no token of theirs works, and no topology counts them.
      const removed = await ask((directory) => directory.removePerson(read.data.person));
      if (removed === undefined) return refusal(404, "person_unknown");
      const workspaces = await ask((directory) => directory.notedWorkspaces());
      const made = await madeBy(read.data.person, ask);
      const { after, commandId: run } = read.data;
      return answered(
        await removalOf({
          person: removed,
          workspaces,
          ...(after === undefined ? {} : { after }),
          ask: (name) => env.WORKSPACE.getByName(name).remove({ run, maker: made(name) }),
        }),
      );
    }
    default:
      return unreachableOperation(operation);
  }
}

function unreachableOperation(operation: never): never {
  throw new Error(`The deployment's routes serve no operation ${String(operation)}`);
}

/**
 * One page of a removal or of its preview: asks the first
 * {@link USAGE_ASKED_MAX} workspaces whose names sort after `after`, each
 * within {@link USAGE_WAIT_MS}, names as unanswered each that did not answer
 * or threw, and names the last it asked as `next` where more remain. Names
 * are compared by code unit, as SQLite's `ORDER BY` compares them, so a
 * workspace noted between two pages sorts the same way in both, and one
 * that sorts before `after` waits for a run from the start.
 */
export async function removalOf(given: {
  readonly person: Pick<ListedPerson, "id" | "name">;
  readonly workspaces: readonly string[];
  readonly after?: string;
  readonly ask: (workspace: string) => Promise<WorkspaceRemoval>;
}): Promise<RemovalAnswer> {
  const { person, after, ask } = given;
  const workspaces = [...given.workspaces]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .filter((workspace) => after === undefined || workspace > after);
  const asked = workspaces.slice(0, USAGE_ASKED_MAX);
  const next = workspaces.length > asked.length ? asked[asked.length - 1] : undefined;
  const answers = await Promise.all(
    asked.map((workspace) =>
      answerWithin({ ask: () => ask(workspace), waitMs: USAGE_WAIT_MS, what: "a person's removal" }),
    ),
  );
  const answeredIn: WorkspaceTakeOversAnswer[] = [];
  const unanswered: string[] = [];
  for (const [index, workspace] of asked.entries()) {
    const removal = answers[index];
    if (removal === undefined) unanswered.push(workspace);
    else answeredIn.push(removalAnswered(workspace, removal));
  }
  return {
    person: person.id,
    name: person.name,
    workspaces: answeredIn,
    unanswered,
    ...(next === undefined ? {} : { next }),
  };
}

// One workspace's part of the answer: its takeovers, or its closing with none.
function removalAnswered(workspace: string, removal: WorkspaceRemoval): WorkspaceTakeOversAnswer {
  const left = removal.bindingsLeft === undefined ? {} : { bindingsLeft: removal.bindingsLeft };
  switch (removal.kind) {
    case "takes_over":
      return {
        workspace,
        ...left,
        takeOvers: removal.takeOvers.map(({ topology, from, reason }) => ({ topology, from, reason })),
      };
    case "closes":
      return { workspace, ...left, takeOvers: [], closes: { positionsHeard: removal.positionsHeard } };
    default:
      return unreachable(removal);
  }
}

/**
 * Who made each workspace, as the directory's rows say, for a removal of
 * `person`: the workspaces whose maker is them, which a removal may close
 * (#470 part 3), read once for the whole page. A workspace with no maker
 * recorded is the deployment owner's, and one noted after this read is
 * judged as someone else's, so at worst it is taken over, never closed.
 */
async function madeBy(
  person: string,
  ask: <T>(call: (directory: DurableObjectStub<DirectoryObject>) => Promise<T>) => Promise<T>,
): Promise<(workspace: string) => WorkspaceMaker> {
  const theirs = new Set(
    (await ask((directory) => directory.othersWorkspaces()))
      .filter((workspace) => workspace.maker === person)
      .map((workspace) => workspace.name),
  );
  return (workspace) => (theirs.has(workspace) ? "removed_person" : "someone_else");
}

/**
 * What `ask` answers, or absent where it did not answer within `waitMs` or
 * threw, which is logged under `what`: one workspace that cannot answer
 * leaves the rest of an answer as it is, and no answer is held longer than
 * the wait.
 */
export async function answerWithin<T>(given: {
  readonly ask: () => Promise<T>;
  readonly waitMs: number;
  readonly what: string;
}): Promise<T | undefined> {
  const { ask, waitMs, what } = given;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const waited = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  try {
    return await Promise.race([ask(), waited]);
  } catch (error) {
    // Logged as the fault it is, and the answer goes on: the owner is told
    // this workspace did not answer, not left without the rest.
    logFault(what, error);
    return undefined;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** Where `usageOf` asks a workspace for its usage: the Worker's `WORKSPACE` namespace, or a test's fake. */
export interface UsageSource {
  getByName(name: string): { usage(now: number): Promise<WorkspaceUsage> };
}

/**
 * A workspace's usage, or absent where it did not answer within `waitMs` or
 * threw, which is logged: one workspace that cannot answer leaves the rest
 * of the list as it is, and the list is never held longer than the wait.
 */
export async function usageOf(given: {
  readonly source: UsageSource;
  readonly workspace: string;
  readonly now: number;
  readonly waitMs: number;
}): Promise<WorkspaceUsage | undefined> {
  const { source, workspace, now, waitMs } = given;
  return answerWithin({
    ask: () => source.getByName(workspace).usage(now),
    waitMs,
    what: "the deployment's people list",
  });
}

function listedOf(workspace: ListedWorkspace, usage: WorkspaceUsage | undefined): ListedWorkspaceAnswer {
  // `othersWorkspaces` lists only workspaces with a maker, so one without is a bug.
  if (workspace.maker === undefined) throw new Error(`Workspace ${workspace.name} was listed with no maker`);
  return {
    workspace: workspace.name,
    maker: workspace.maker,
    opened: workspace.opened,
    ...(usage === undefined
      ? {}
      : { usage: { positionsHeard: usage.positionsHeard, writtenInDay: usage.writtenInDay } }),
  };
}

function deploymentSecretOf(env: Cloudflare.Env): Secret<string> {
  if (env.DEPLOYMENT_SECRET === undefined) {
    throw new Error("The deployment has no DEPLOYMENT_SECRET: no person token can be signed");
  }
  return new Secret(env.DEPLOYMENT_SECRET);
}

async function readJson(
  request: Request,
): Promise<
  { readonly kind: "read"; readonly value: unknown } | { readonly kind: "refused"; readonly response: Response }
> {
  const bytes = await readBody(request);
  if (bytes !== null && bytes.byteLength > REQUEST_BODY_MAX_BYTES) {
    return { kind: "refused", response: refusal(413, "request_body_too_large") };
  }
  try {
    return {
      kind: "read",
      value: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes ?? new Uint8Array())),
    };
  } catch {
    return { kind: "refused", response: refusal(400, "request_body_not_json") };
  }
}

function refusal(
  status: number,
  code: string,
  message?: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify({ error: { code, ...(message === undefined ? {} : { message }) } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function answered(body: AddedPersonAnswer | AllowanceAnswer | ListedPeopleAnswer | RemovalAnswer): Response {
  // Under `result`, as the core's boundary answers, so the CLI reads both alike.
  return new Response(JSON.stringify({ result: body }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
