import {
  type AddedPersonAnswer,
  addedPersonAnswer,
  isPersonName,
  type ListedPeopleAnswer,
  type ListedWorkspaceAnswer,
  listedPeopleAnswer,
  PERSON_NAME_MAX_LENGTH,
  Secret,
} from "@politburo/core";
import type { z } from "zod";
import { type Options, parseOptions, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { shellWord } from "../hook/shell-word.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { givenCommandId, openOwner } from "./owner.ts";

// `politburo person add <name>` and `politburo person list`: the deployment's
// owner adds a person to the deployment's directory, and lists who is in it
// and the workspaces others made (#462 part 2). Both go to the deployment's
// own routes, `/d/v1/add_person` and `/d/v1/list_people`, which belong to no
// workspace and which the host serves to the owner token alone. `person add`
// prints the person's token on standard output, with what to hand over
// beside it: nothing keeps the token, so only a run under the same command id
// shows it again. It is the second secret the CLI prints, after
// `issue-code`'s invite.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  "command-id": { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const PERSON_OPTIONS: Options = OPTIONS;

const SUBCOMMANDS = "Name what to do: person add <name>, or person list.";

/**
 * What the command says of a refusal its routes mean in their own way. A
 * deployment's routes answer every caller but the owner token as a route
 * the server does not have, so a guest learns nothing of them; and a
 * deployment with no directory says what its configuration lacks.
 */
export const PEOPLE_SENTENCES: Readonly<Record<string, string>> = {
  route_unknown:
    "Only the deployment's owner token reaches its people, and the server answers any other token so, as it does a server that runs a version of Politburo without them: check POLITBURO_OWNER_TOKEN, then that POLITBURO_URL is the server's base URL.",
  directory_missing:
    "This deployment has no directory of its people, so no one but its owner can be added yet: the server's message above says what its configuration needs.",
};

/** `person add` or `person list`, by the first argument. */
export async function person(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const [which, ...rest] = args;
  const json = args.includes("--json");
  if (which === "add") return addPerson(io, rest);
  if (which === "list") return listPeople(io, rest);
  // What was given is not repeated: it may be a secret pasted in the wrong place.
  return failUsage(io, { json, message: SUBCOMMANDS });
}

/** The answer with the token wrapped as it is read, so nothing but the one line meant for it can print it. */
type Added = Omit<AddedPersonAnswer, "token"> & { readonly token: Secret<string> };

const added: z.ZodType<Added, unknown> = addedPersonAnswer.transform(
  ({ token, ...rest }): Added => ({ ...rest, token: new Secret(token) }),
);

/**
 * Adds a person under a command id, a new one each run unless `--command-id`
 * names one. The client sends the same id again after a lost answer, and the
 * server gives back the person the first call made with the same token, so
 * an owner who lost the answer still gets a token that works. Run again with
 * the same `--command-id`, it prints that token again; run without one, it
 * adds another person.
 */
async function addPerson(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "the person's name" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument: name } = options.value;
  // The name is not repeated: it was given as an argument.
  if (!isPersonName(name)) {
    return failUsage(io, {
      json,
      message: `A person's name is 1 to ${PERSON_NAME_MAX_LENGTH} characters, not all spaces, with no control character and none a reader cannot see.`,
    });
  }
  const given = givenCommandId(values["command-id"]);
  if (!given.ok) return failUsage(io, { json, message: given.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const { server, credential } = owner.value;

  const commandId = given.value ?? io.newCommandId();
  const result = await callRetrying(
    { server, operation: "add_person", body: { name, commandId }, credential, answer: added },
    io.sleep,
  );
  if (result.kind !== "ok") {
    return failCall(io, {
      json,
      failure: result,
      caller: "person",
      sentences: PEOPLE_SENTENCES,
      sameId: {
        commandId,
        sentence: `The person may have been added: run politburo person add again with the same name and --command-id ${commandId}, which gives back that person if they were, since a run without it adds a second person.`,
      },
    });
  }
  const person = result.value;
  // The command that shows the token again, under the name the directory
  // keeps, which a retry must send, and naming where this run reached.
  const again = addAgainCommand({
    cli: io.cli,
    name: person.name,
    commandId,
    workspace: server.workspace,
    ...(values.url === undefined ? {} : { url: server.base }),
  });
  // A used --command-id gives back the person it added; one added by another
  // name may be another person, whose token must not be handed to this one,
  // or the same one typed another way, who needs the name first given.
  if (person.name !== name) {
    io.stderr(
      json
        ? `${visibleJson({ error: { code: "command_id_reused", person: person.person, name: person.name } })}\n`
        : `politburo: refused: command_id_reused\nThat --command-id added person ${person.person} as ${visibleLine(person.name)}, by another name, so it added no one now and prints no token. If that is who you meant, see their token with ${visibleLine(again)}; if not, run person add again without --command-id to add this person.\n`,
    );
    return EXIT.refused;
  }
  const line = json
    ? `${visibleJson({ ...person, token: person.token.reveal(), server: server.base, workspace: server.workspace, commandId })}\n`
    : handOver({
        person,
        server,
        again,
        cli: io.cli,
        ...(values.url === undefined ? {} : { urlGiven: true }),
      });
  // The token is the command's whole point: if it never left the process, say how to see it.
  const written = await io.print(line);
  if (written !== "written") {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "not_printed", reason: written.unwritten, commandId } })}\n`
        : `politburo: person ${person.person} was added, but their token could not be written to standard output (${written.unwritten}). Run ${visibleLine(again)} to see it.\n`,
    );
    return EXIT.fault;
  }
  return EXIT.ok;
}

/**
 * `person add` as a shell runs it again to show the same token: the name the
 * directory keeps and the command id, which together give back that person,
 * with the workspace and, where the run was given one, the server, so the
 * owner's shell cannot send it elsewhere. Each value is one shell word, and
 * prints as it is, since a name the core accepts holds no character that
 * `visibleLine` escapes.
 */
function addAgainCommand(given: {
  readonly cli: string;
  readonly name: string;
  readonly commandId: string;
  readonly workspace: string;
  readonly url?: string;
}): string {
  const { cli, name, commandId, workspace, url } = given;
  const where = `--workspace ${shellWord(workspace)}${url === undefined ? "" : ` --url ${shellWord(url)}`}`;
  // The name comes last, after `--`, so one that begins with a dash is read as the name, not as an option.
  return `${cli} person add --command-id ${shellWord(commandId)} ${where} -- ${shellWord(name)}`;
}

/**
 * What `person add` prints: who was added, the token with the command that
 * shows it again, and what to hand over with it. The token is the only line
 * of it that is a secret; the rest says where the person reaches the
 * deployment and what they can do there, which is nothing until an owner of
 * a topology binds a role to their id.
 */
function handOver(given: {
  readonly person: Added;
  readonly server: { readonly base: string; readonly workspace: string };
  /** The command that shows the token again, as {@link addAgainCommand} writes it. */
  readonly again: string;
  readonly cli: string;
  readonly urlGiven?: true;
}): string {
  const { person, server, again, cli } = given;
  const { base, workspace } = server;
  const name = visibleLine(person.name);
  // The line is run in the owner's shell, where POLITBURO_WORKSPACE may name
  // another workspace, so it names this one, and the server where it was given.
  const where = `--workspace ${workspace}${given.urlGiven === true ? ` --url ${shellWord(base)}` : ""}`;
  return [
    `Added ${name} as person ${person.person}.`,
    "",
    `Their token. Nothing keeps it: only ${visibleLine(again)} shows it again:`,
    person.token.reveal(),
    "",
    `Hand ${name} the token, by a way only they read, with where to use it:`,
    `  POLITBURO_URL=${shellWord(base)}`,
    `  POLITBURO_WORKSPACE=${workspace}`,
    "  POLITBURO_OWNER_TOKEN=<the token above>",
    "",
    "Until an owner of a topology binds a role to their id, they can do nothing there, and every call of theirs is answered as if the workspace were not there:",
    `  ${cli} bind-role ${where} --person ${person.person} --topology <topology>`,
    "",
    "Politburo's page for a guest, docs/guest.md in its repository, says what you can see of their work. Pass it on with the token.",
    "",
  ].join("\n");
}

/**
 * Lists the deployment's people, removed ones marked, and each workspace
 * someone other than the owner made, with what it costs: the positions it heard from and
 * how many events it wrote in a day, where it answered in time.
 */
async function listPeople(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  if (values["command-id"] !== undefined) {
    return failUsage(io, { json, message: "person list changes nothing, so it takes no --command-id." });
  }
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const { server, credential } = owner.value;

  const result = await callRetrying(
    { server, operation: "list_people", body: {}, credential, answer: listedPeopleAnswer },
    io.sleep,
  );
  if (result.kind !== "ok") {
    return failCall(io, { json, failure: result, caller: "person", sentences: PEOPLE_SENTENCES });
  }
  return printAnswer(io, { text: json ? `${visibleJson(result.value)}\n` : listed(result.value), json });
}

function listed(answer: ListedPeopleAnswer): string {
  const people =
    answer.people.length === 0
      ? ["No one but you has been added."]
      : answer.people.map((each) => `${each.person} ${visibleLine(each.name)}${each.removed ? " (removed)" : ""}`);
  const workspaces =
    answer.workspaces.length === 0
      ? ["No one else has made a workspace."]
      : answer.workspaces.map((workspace, index) =>
          workspaceLine(workspace, answer.stoppedShort !== undefined && index >= answer.stoppedShort.asked),
        );
  const short =
    answer.stoppedShort === undefined
      ? []
      : [
          `Only the first ${answer.stoppedShort.asked} of ${answer.stoppedShort.of} workspaces were asked what they use.`,
        ];
  return [...people, "", "Workspaces others made:", ...workspaces, ...short, ""].join("\n");
}

function workspaceLine(workspace: ListedWorkspaceAnswer, notAsked: boolean): string {
  const usage =
    workspace.usage === undefined
      ? notAsked
        ? "not asked"
        : "did not answer"
      : `${count(workspace.usage.positionsHeard, "position")} heard from, ${count(workspace.usage.writtenInDay, "event")} written in the last day`;
  return `  ${visibleLine(workspace.workspace)} made by ${workspace.maker}, ${workspace.opened ? "open" : "not open"}: ${usage}`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
