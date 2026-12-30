import {
  type AddedPersonAnswer,
  type AllowanceAnswer,
  addedPersonAnswer,
  allowanceAnswer,
  isPersonName,
  type ListedPeopleAnswer,
  type ListedWorkspaceAnswer,
  listedPeopleAnswer,
  PERSON_NAME_MAX_LENGTH,
  PERSON_WORKSPACES_MAX,
  previewRemovalRequest,
  type RaisesLimits,
  type RemovalAnswer,
  removalAnswer,
  renewedPersonAnswer,
  renewPersonRequest,
  Secret,
  setAllowanceRequest,
} from "@politburo/core";
import type { z } from "zod";
import { type Options, parseOptions, parseOptionsAndOne } from "../arguments/arguments.ts";
import { type CallResult, callRetrying } from "../client/client.ts";
import { ENV } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { shellWord } from "../hook/shell-word.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { givenCommandId, openOwner } from "./owner.ts";

// `politburo person add <name>`, `politburo person list` and `politburo
// person renew <person>`: the deployment's owner adds a person to the
// deployment's directory, lists who is in it and the workspaces others made
// (#462 part 2), and renews a person's token (part 3). They go to the
// deployment's own routes, `/d/v1/add_person`, `/d/v1/list_people` and
// `/d/v1/renew_person`, which belong to no
// workspace and which the host serves to the owner token alone. `person add`
// and `person renew` print the person's token on standard output, with what
// to hand over beside it: nothing keeps the token, so only a run under the
// same command id shows it again. It is the second secret the CLI prints,
// after `issue-code`'s invite. `person remove <person>` shows what removing a
// person would move, asks for a yes on standard input, then removes them
// (#462 part 4). `person add --workspaces <n> --raise-limits yes|no` and
// `person allow <person>` set the two things the directory keeps on a
// person's row for when a person may make a workspace (#470 part 4), which
// nothing reads yet, so every line that shows them says they are kept for
// later.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  "command-id": { type: "string" },
  workspaces: { type: "string" },
  "raise-limits": { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const PERSON_OPTIONS: Options = OPTIONS;

const SUBCOMMANDS =
  "Name what to do: person add <name>, person allow <person>, person list, person renew <person>, or person remove <person>.";

/**
 * What each command that shows a person's allowance says of it: how a
 * person makes a workspace and what counts against their number (#470 part
 * 5), and that a server from before that change lets no person make one,
 * since this CLI may call a server older than itself.
 */
export const ALLOWANCE_MEANING =
  "A person makes a workspace by applying a topology in a name no one has opened, and each workspace they made counts against their number, closed ones included. A server from before #470 part 5 lets only the server's owner make one.";

type Allowance = { readonly workspaces?: number; readonly raisesLimits?: RaisesLimits };

/**
 * The allowance given as options, each only where it was given: a whole
 * number of workspaces from 0 to the bound, and yes or no for raising the
 * limits. Neither value is repeated in a refusal, since an option's value
 * may be a secret typed in the wrong place.
 */
function givenAllowance(values: {
  readonly workspaces?: string | boolean | undefined;
  readonly "raise-limits"?: string | boolean | undefined;
}):
  | { readonly ok: true; readonly value: Allowance }
  | { readonly ok: false; readonly error: { readonly message: string } } {
  const { workspaces, "raise-limits": raise } = values;
  let number: number | undefined;
  if (workspaces !== undefined) {
    number = typeof workspaces === "string" && /^[0-9]{1,3}$/.test(workspaces) ? Number(workspaces) : Number.NaN;
    if (!(number <= PERSON_WORKSPACES_MAX)) {
      return {
        ok: false,
        error: { message: `--workspaces is a whole number from 0 to ${PERSON_WORKSPACES_MAX}.` },
      };
    }
  }
  if (raise !== undefined && raise !== "yes" && raise !== "no") {
    return { ok: false, error: { message: "--raise-limits is yes or no." } };
  }
  return {
    ok: true,
    value: {
      ...(number === undefined ? {} : { workspaces: number }),
      ...(raise === undefined ? {} : { raisesLimits: raise }),
    },
  };
}

/** The options that set an allowance, as a shell runs them again, each only where it was sent. */
function allowanceWords(allowance: Allowance): string {
  return `${allowance.workspaces === undefined ? "" : ` --workspaces ${allowance.workspaces}`}${
    allowance.raisesLimits === undefined ? "" : ` --raise-limits ${allowance.raisesLimits}`
  }`;
}

/** A refusal of options that only person add and person allow take, for the commands that take neither. */
function allowanceGivenTo(
  command: string,
  values: { readonly workspaces?: unknown; readonly "raise-limits"?: unknown },
): { readonly message: string } | undefined {
  return values.workspaces === undefined && values["raise-limits"] === undefined
    ? undefined
    : { message: `${command} sets no allowance: --workspaces and --raise-limits go with person add or person allow.` };
}

/**
 * What the command says of a refusal its routes mean in their own way. A
 * deployment's routes answer every caller but the owner token as a route
 * the server does not have, so a guest learns nothing of them; and a
 * deployment with no directory says what its configuration lacks.
 */
export const PEOPLE_SENTENCES: Readonly<Record<string, string>> = {
  route_unknown:
    "Only the server's owner token reaches its people, and the server answers any other token so, as it does a server that runs a version of Politburo without them: check POLITBURO_OWNER_TOKEN, then that POLITBURO_URL is the server's base URL.",
  directory_missing:
    "This server has no directory of its people, so no one but its owner can be added yet: the server's message above says what its configuration needs.",
  person_unknown: "The directory holds no person by that id: person list shows the ids it holds.",
  person_removed:
    "That person was removed, so no token is given for them, since a removed person's token reads as nobody: to let them back in, add them again under a new command id.",
  command_id_reused:
    "That --command-id renewed another person's token, so it renews nothing here: run again without --command-id, or with the one that renewal printed for this person.",
};

/** `person add`, `person allow`, `person list`, `person renew` or `person remove`, by the first argument. */
export async function person(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const [which, ...rest] = args;
  const json = args.includes("--json");
  if (which === "add") return addPerson(io, rest);
  if (which === "allow") return allowPerson(io, rest);
  if (which === "list") return listPeople(io, rest);
  if (which === "remove") return removePerson(io, rest);
  if (which === "renew") return renewPerson(io, rest);
  // What was given is not repeated: it may be a secret pasted in the wrong place.
  return failUsage(io, { json, message: SUBCOMMANDS });
}

/** The answer with the token wrapped as it is read, so nothing but the one line meant for it can print it. */
type Added = Omit<AddedPersonAnswer, "token"> & { readonly token: Secret<string> };

const added: z.ZodType<Added, unknown> = addedPersonAnswer.transform(
  ({ token, ...rest }): Added => ({ ...rest, token: new Secret(token) }),
);

const renewed: z.ZodType<Added, unknown> = renewedPersonAnswer.transform(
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
  const allowance = givenAllowance(values);
  if (!allowance.ok) return failUsage(io, { json, message: allowance.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const { server, credential } = owner.value;

  const commandId = given.value ?? io.newCommandId();
  const where = {
    workspace: server.workspace,
    allowance: allowance.value,
    ...(values.url === undefined ? {} : { url: server.base }),
  };
  // The allowance is sent only where it was given, so a server from before
  // #470 part 4, whose request refuses a key more, still adds a person given none.
  const result = await callRetrying(
    { server, operation: "add_person", body: { name, commandId, ...allowance.value }, credential, answer: added },
    io.sleep,
  );
  if (result.kind !== "ok") {
    return failCall(io, {
      json,
      failure: result,
      caller: "person",
      sentences:
        allowance.value.workspaces === undefined && allowance.value.raisesLimits === undefined
          ? ADD_SENTENCES
          : ADD_WITH_ALLOWANCE_SENTENCES,
      // Named as this run was given it, which a name the core accepts prints
      // as it is, so the command runs as printed whatever workspace the next
      // shell's POLITBURO_WORKSPACE names, and whatever server its
      // POLITBURO_URL names where this run was given --url; a run that took
      // its server from POLITBURO_URL prints none, so the next goes where
      // that shell's variable points.
      sameId: {
        commandId,
        sentence: `The person may have been added: run ${addAgainCommand({ cli: io.cli, name, commandId, ...where })}, which gives back that person if they were, since a run without the same --command-id adds a second person.`,
      },
    });
  }
  const person = result.value;
  // The command that shows the token again, under the name the directory
  // keeps, which a retry must send, and naming where this run reached.
  const again = addAgainCommand({ cli: io.cli, name: person.name, commandId, ...where });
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
        allowance: allowance.value,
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
 * with the workspace and any explicit `--url` so the next shell cannot
 * override them. Without `--url`, the next run goes where that shell's
 * POLITBURO_URL points. Each value is one shell word and prints as it is,
 * since a name the core accepts holds no character that `visibleLine` escapes.
 */
function addAgainCommand(given: {
  readonly cli: string;
  readonly name: string;
  readonly commandId: string;
  readonly workspace: string;
  /** As the add was sent, since the same id with another allowance is refused. */
  readonly allowance: Allowance;
  readonly url?: string;
}): string {
  const { cli, name, commandId, workspace, url } = given;
  const where = `--workspace ${shellWord(workspace)}${url === undefined ? "" : ` --url ${shellWord(url)}`}`;
  // The name comes last, after `--`, so one that begins with a dash is read as the name, not as an option.
  return `${cli} person add --command-id ${shellWord(commandId)} ${where}${allowanceWords(given.allowance)} -- ${shellWord(name)}`;
}

/**
 * What person add says of a refusal: as every person command does, but for
 * a used command id, which it is refused for once the add it made was sent
 * with another allowance (#470 part 4); one that made a person by another
 * name is answered, not refused, and told apart from the answer.
 */
const ADD_SENTENCES: Readonly<Record<string, string>> = {
  ...PEOPLE_SENTENCES,
  command_id_reused:
    "That --command-id added a person with another --workspaces or --raise-limits, so it added no one now and prints no token: run again with the options that add was first sent with, which its run printed, or without --command-id to add a person.",
};

/**
 * What person add says of a refusal where an allowance was given: a server
 * from before #470 part 4 refuses a request with a key more, and an add
 * with none is never refused so by it.
 */
const ADD_WITH_ALLOWANCE_SENTENCES: Readonly<Record<string, string>> = {
  ...ADD_SENTENCES,
  request_invalid:
    "The server refused the request, as one that runs a version of Politburo from before person add took --workspaces and --raise-limits does: add the person without them, then set their allowance with person allow once the server is updated. If it is up to date, check the options you gave.",
};

/**
 * Sets a person's allowance, as the deployment's owner: the number of
 * workspaces they may make, whether they may raise the limits in them, or
 * both, and changes only what it names. It goes under a command id, a new one
 * each run unless `--command-id` names one, which the directory keeps with
 * the change, so a retry that arrives after a later allow undoes nothing.
 * Nothing reads the allowance yet, and what it prints says so.
 */
async function allowPerson(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "the person's id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument: person } = options.value;
  const given = givenCommandId(values["command-id"]);
  if (!given.ok) return failUsage(io, { json, message: given.error.message });
  const allowance = givenAllowance(values);
  if (!allowance.ok) return failUsage(io, { json, message: allowance.error.message });
  if (allowance.value.workspaces === undefined && allowance.value.raisesLimits === undefined) {
    return failUsage(io, { json, message: "Name what to allow: --workspaces <n>, --raise-limits yes|no, or both." });
  }
  const commandId = given.value ?? io.newCommandId();
  const request = setAllowanceRequest.safeParse({ person, commandId, ...allowance.value });
  // The id is not repeated: it was given as an argument, and may be a token pasted in the wrong place.
  if (!request.success) {
    return failUsage(io, { json, message: "A person's id is p- and a UUID, as person add and person list print it." });
  }
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const { server, credential } = owner.value;
  const url = values.url === undefined ? "" : ` --url ${shellWord(server.base)}`;
  const again = `${io.cli} person allow --command-id ${shellWord(commandId)} --workspace ${shellWord(server.workspace)}${url}${allowanceWords(allowance.value)} ${request.data.person}`;

  const result = await callRetrying(
    { server, operation: "set_allowance", body: request.data, credential, answer: allowanceAnswer },
    io.sleep,
  );
  if (result.kind !== "ok") {
    return failCall(io, {
      json,
      failure: result,
      caller: "person",
      sentences: ALLOW_SENTENCES,
      // The id guards only a change the directory stored: one whose every
      // answer was lost before it may never have landed, so sent again after a
      // later allow it would set its values over that one's.
      sameId: {
        commandId,
        sentence: `The allowance may have been set: run ${again}, which changes nothing more if it was, but only if no person allow was made for them since, since one that never landed would then undo that later change.`,
      },
    });
  }
  return printAnswer(io, {
    text: json
      ? `${visibleJson({ ...result.value, commandId })}\n`
      : allowedText({ answer: result.value, sent: allowance.value }),
    json,
  });
}

/** What person allow says of a refusal: as every person command does, in words of its own where a token is not what it is about. */
const ALLOW_SENTENCES: Readonly<Record<string, string>> = {
  ...PEOPLE_SENTENCES,
  route_unknown:
    "Only the server's owner token reaches its people, and the server answers any other token so, as it does a server that runs a version of Politburo from before person allow: check POLITBURO_OWNER_TOKEN, then that POLITBURO_URL is the server's base URL.",
  person_removed:
    "That person was removed, so nothing of theirs could use an allowance, and none was set: to let them back in, add them again, with the allowance, under a new command id.",
  command_id_reused:
    "That --command-id set an allowance for another person, or other values, so it set nothing here: run again without --command-id.",
};

/**
 * What person allow prints: whose allowance it is and what it now holds,
 * what it means, and, where a no is what they now hold and was sent, that
 * a yes taken back holds from the next plan or apply in a workspace of
 * theirs, since a limit already applied stays until then. Run again under
 * an earlier id after a later allow, it changes nothing and the answer
 * holds the later values, so it says so where they differ from what was
 * sent.
 */
function allowedText(given: { readonly answer: AllowanceAnswer; readonly sent: Allowance }): string {
  const { answer, sent } = given;
  const changedSince =
    (sent.workspaces !== undefined && sent.workspaces !== answer.workspaces) ||
    (sent.raisesLimits !== undefined && sent.raisesLimits !== answer.raisesLimits);
  return [
    changedSince
      ? `That --command-id set the allowance of ${visibleLine(answer.name)}, person ${answer.person}, before, and a later person allow changed it since, so this run changed nothing. It now holds:`
      : `Set the allowance of ${visibleLine(answer.name)}, person ${answer.person}.`,
    allowanceText(answer),
    ALLOWANCE_MEANING,
    ...(sent.raisesLimits === "no" && answer.raisesLimits === "no"
      ? [
          "Where they had a yes, taking it back holds from the next plan or apply in a workspace they made: the limits applied there before stay until then.",
        ]
      : []),
    "",
  ].join("\n");
}

/**
 * Renews a person's token under a command id, a new one each run unless
 * `--command-id` names one, as `person add` does: the client sends the same
 * id again after a lost answer, and the server raises nothing more and gives
 * back the person's current token, so a lost answer never ends the token it
 * carried. Run again without `--command-id`, it renews again, which ends the
 * token the last run printed.
 */
async function renewPerson(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "the person's id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument: person } = options.value;
  const notHere = allowanceGivenTo("person renew", values);
  if (notHere !== undefined) return failUsage(io, { json, message: notHere.message });
  const given = givenCommandId(values["command-id"]);
  if (!given.ok) return failUsage(io, { json, message: given.error.message });
  const commandId = given.value ?? io.newCommandId();
  const request = renewPersonRequest.safeParse({ person, commandId });
  // The id is not repeated: it was given as an argument, and may be a token pasted in the wrong place.
  if (!request.success) {
    return failUsage(io, { json, message: "A person's id is p- and a UUID, as person add and person list print it." });
  }
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const { server, credential } = owner.value;
  // Run in the owner's shell, where POLITBURO_WORKSPACE and POLITBURO_URL may
  // name others, so it names the workspace this run used and, where it was
  // given --url, the server it reached, as person add's command does; without
  // --url it goes where that shell's POLITBURO_URL points. Built
  // before the call, since a lost answer needs it too.
  const url = values.url === undefined ? "" : ` --url ${shellWord(server.base)}`;
  const again = `${io.cli} person renew --command-id ${shellWord(commandId)} --workspace ${shellWord(server.workspace)}${url} ${request.data.person}`;

  const result = await callRetrying(
    { server, operation: "renew_person", body: request.data, credential, answer: renewed },
    io.sleep,
  );
  if (result.kind !== "ok") {
    return failCall(io, {
      json,
      failure: result,
      caller: "person",
      sentences: PEOPLE_SENTENCES,
      // A plain run again renews once more: the owner who stops here may have
      // ended the person's token without knowing, so it names the id that
      // gives back the token a lost renewal made.
      sameId: {
        commandId,
        sentence: `The token may have been renewed, which ends every earlier one of theirs: run ${again} to see the new one if it was, since a run without the same --command-id renews again.`,
      },
    });
  }
  const renewal = result.value;
  const line = json
    ? `${visibleJson({ ...renewal, token: renewal.token.reveal(), server: server.base, workspace: server.workspace, commandId })}\n`
    : renewedText({ person: renewal, server, again });
  const written = await io.print(line);
  if (written !== "written") {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "not_printed", reason: written.unwritten, commandId } })}\n`
        : `politburo: the token of person ${renewal.person} was renewed, but the new one could not be written to standard output (${written.unwritten}). Run ${visibleLine(again)} to see it.\n`,
    );
    return EXIT.fault;
  }
  return EXIT.ok;
}

/**
 * What `person renew` prints: whose token was renewed, the new token, and
 * that every earlier token now reads as nobody, with the three lines to hand
 * over, since only the token changed.
 */
function renewedText(given: {
  readonly person: Added;
  readonly server: { readonly base: string; readonly workspace: string };
  readonly again: string;
}): string {
  const { person, server, again } = given;
  const { base, workspace } = server;
  const name = visibleLine(person.name);
  return [
    `Renewed the token of ${name}, person ${person.person}. Every token of theirs from before now reads as nobody.`,
    "",
    `Their new token. Nothing keeps it: only ${visibleLine(again)} shows it again:`,
    person.token.reveal(),
    "",
    `Hand ${name} the new token, by a way only they read, with where to use it, as before:`,
    `  POLITBURO_URL=${shellWord(base)}`,
    `  POLITBURO_WORKSPACE=${workspace}`,
    "  POLITBURO_OWNER_TOKEN=<the token above>",
    "",
    "Their roles, mail and workspaces are as they were: only the token changed.",
    "",
  ].join("\n");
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
  readonly allowance: Allowance;
  readonly urlGiven?: true;
}): string {
  const { person, server, again, cli, allowance } = given;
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
    "Until an owner of a topology binds a role to their id, they can do nothing in a workspace another made, and every call of theirs there but an apply is answered as if the workspace were not there; where they are allowed workspaces of their own, they may still make one, by applying a topology in a name no one has opened. A role is bound so:",
    `  ${cli} bind-role ${where} --person ${person.person} --topology <topology>`,
    "",
    "Politburo's page for a guest, docs/guest.md in its repository, says what you can see of their work. Pass it on with the token.",
    "",
    // Said only where an allowance was given, so an add without one prints what it always did.
    ...(allowance.workspaces === undefined && allowance.raisesLimits === undefined
      ? []
      : [
          // What this run was sent with: an add from before may have kept none, and a person allow since may have changed it, which person list shows.
          `This run was sent with ${count(allowance.workspaces ?? 0, "workspace")} of their own, and raising the limits in them: ${allowance.raisesLimits ?? "no"}. person list shows their allowance as it is now.`,
          ALLOWANCE_MEANING,
          "",
        ]),
  ].join("\n");
}

/** A person's allowance in a few words, as each command that shows one prints it. */
function allowanceText(allowance: { readonly workspaces: number; readonly raisesLimits: RaisesLimits }): string {
  return `Their allowance: ${count(allowance.workspaces, "workspace")} of their own, and raising the limits in them: ${allowance.raisesLimits}.`;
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
  const notHere = allowanceGivenTo("person list", values);
  if (notHere !== undefined) return failUsage(io, { json, message: notHere.message });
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
  // Only a workspace open counts as made: a name not open is a first apply
  // still running, one refused or cut off whose claim has not lapsed, or one
  // whose opened mark the next apply there writes.
  const made = (person: string): number =>
    answer.workspaces.filter((workspace) => workspace.maker === person && workspace.opened).length;
  const people =
    answer.people.length === 0
      ? ["No one but you has been added."]
      : answer.people.map(
          (each) =>
            `${each.person} ${visibleLine(each.name)}${each.removed ? " (removed)" : ""}${
              // A host from before #470 part 4 sends no allowance, so none is shown.
              each.workspaces === undefined || each.raisesLimits === undefined
                ? ""
                : `: made ${made(each.person)} of ${count(each.workspaces, "workspace")}, raising the limits ${each.raisesLimits}`
            }`,
        );
  const later = answer.people.some((each) => each.workspaces !== undefined) ? [ALLOWANCE_MEANING] : [];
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
  return [...people, ...later, "", "Workspaces others made:", ...workspaces, ...short, ""].join("\n");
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

/**
 * Removes a person from the deployment, as its owner: first asks what the
 * removal would move and prints it, then reads standard input to its end,
 * and removes them only if it holds `yes` and nothing else. Their token
 * stops working at once, and in each topology where no owner who can still
 * sign in is left, the deployment's owner takes the removed one's binding.
 * Standard input carries the answer, so the token comes from the
 * environment alone. Run again, it finishes a removal that was cut off or
 * that a workspace did not answer: the person stays removed, and a
 * takeover already made is not made twice.
 */
async function removePerson(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "the person's id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument: person } = options.value;
  // The id is not repeated: it was given as an argument, and may be a secret pasted in the wrong place.
  if (!previewRemovalRequest.safeParse({ person }).success) {
    return failUsage(io, { json, message: "A person's id is one person list names, as p- and then a UUID." });
  }
  const notHere = allowanceGivenTo("person remove", values);
  if (notHere !== undefined) return failUsage(io, { json, message: notHere.message });
  const given = givenCommandId(values["command-id"]);
  if (!given.ok) return failUsage(io, { json, message: given.error.message });
  const set = io.env[ENV.ownerToken];
  if (set === undefined || set === "") {
    return failUsage(io, {
      json,
      message: `person remove reads its yes on standard input, so it takes the owner token from ${ENV.ownerToken} alone: set it.`,
    });
  }
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const { server, credential } = owner.value;

  const preview = await everyPage((after) =>
    callRetrying(
      { server, operation: "preview_removal", body: { person, ...after }, credential, answer: removalAnswer },
      io.sleep,
    ),
  );
  if (preview.kind !== "ok") {
    return failCall(io, { json, failure: preview, caller: "person", sentences: PEOPLE_SENTENCES });
  }
  const shown = await io.print(
    json ? `${visibleJson({ preview: preview.value })}\n` : removalText({ answer: preview.value, made: "would" }),
  );
  if (shown !== "written") {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "not_printed", reason: shown.unwritten } })}\n`
        : `politburo: what removing them would do could not be written to standard output (${shown.unwritten}), so no one was removed.\n`,
    );
    return EXIT.fault;
  }
  if (!json) {
    io.stderr(
      io.stdinIsTerminal
        ? "Type yes and end the input (Ctrl-D) to remove them; anything else removes no one.\n"
        : "Reading the answer from standard input: yes removes them, anything else removes no one.\n",
    );
  }
  const answer = utf8Text(await io.stdin());
  if (answer === undefined || answer.trim() !== "yes") {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "not_confirmed" } })}\n`
        : "politburo: refused: not_confirmed\nThe answer was not yes, so no one was removed.\n",
    );
    return EXIT.refused;
  }

  const commandId = given.value ?? io.newCommandId();
  const removed = await everyPage((after) =>
    callRetrying(
      { server, operation: "remove_person", body: { person, commandId, ...after }, credential, answer: removalAnswer },
      io.sleep,
    ),
  );
  if (removed.kind !== "ok") {
    return failCall(io, {
      json,
      failure: removed,
      caller: "person",
      sentences: PEOPLE_SENTENCES,
      sameId: {
        commandId,
        sentence: `The person may have been removed: run ${io.cli} person remove again, which finishes a removal that was cut off and moves nothing twice.`,
      },
    });
  }
  const printed = await printAnswer(io, {
    text: json ? `${visibleJson({ removed: removed.value })}\n` : removalText({ answer: removed.value, made: "did" }),
    json,
  });
  const { unanswered } = removed.value;
  if (printed !== EXIT.ok || unanswered.length === 0) return printed;
  // Unfinished: a workspace that did not answer may still hold a topology
  // no owner who can sign in is left in, so a script must not read it as done.
  io.stderr(
    json
      ? `${visibleJson({ error: { code: "removal_unfinished", unanswered } })}\n`
      : `politburo: the removal is not finished: ${unanswered.map(visibleLine).join(", ")} did not answer. Run politburo person remove ${person} again to finish there; it moves nothing twice.\n`,
  );
  return EXIT.fault;
}

/**
 * Asks for each page of a removal or its preview, each after the workspace
 * the page before named as `next`, until one names none, and joins them into
 * one answer, so every workspace the directory noted is asked. A page whose
 * `next` does not sort after the one it was asked after would never end, and
 * is a fault.
 */
async function everyPage(
  ask: (after: { readonly after?: string }) => Promise<CallResult<RemovalAnswer>>,
): Promise<CallResult<RemovalAnswer>> {
  const first = await ask({});
  if (first.kind !== "ok") return first;
  const workspaces = [...first.value.workspaces];
  const unanswered = [...first.value.unanswered];
  let after = first.value.next;
  while (after !== undefined) {
    const page = await ask({ after });
    if (page.kind !== "ok") return page;
    workspaces.push(...page.value.workspaces);
    unanswered.push(...page.value.unanswered);
    const next = page.value.next;
    if (next !== undefined && !(next > after)) {
      return { kind: "fault", status: 200, reason: "the server named a next page that does not come after the last" };
    }
    after = next;
  }
  return { kind: "ok", value: { person: first.value.person, name: first.value.name, workspaces, unanswered } };
}

/** What `person remove` prints of a removal's preview, which `would` happen, or of the removal, which it `did`. */
function removalText(given: { readonly answer: RemovalAnswer; readonly made: "would" | "did" }): string {
  const { answer, made } = given;
  const who = `${visibleLine(answer.name)} (${answer.person})`;
  const closings = answer.workspaces.flatMap(({ workspace, closes }) =>
    closes === undefined ? [] : [`  workspace ${visibleLine(workspace)}: ${heardText(closes.positionsHeard)}`],
  );
  const moves = answer.workspaces.flatMap((workspace) =>
    workspace.takeOvers.map(
      (takeOver) =>
        `  workspace ${visibleLine(workspace.workspace)}, topology ${visibleLine(takeOver.topology)}: from ${takeOver.from}, ${
          takeOver.reason === "removed" ? "who is removed" : "whom the directory never gave"
        }`,
    ),
  );
  const left = answer.workspaces.flatMap(({ workspace, bindingsLeft }) =>
    (bindingsLeft ?? []).map(
      ({ topology, role, owners }) =>
        `  workspace ${visibleLine(workspace)}, topology ${visibleLine(topology)}, ${visibleLine(role)}: ${owners.length === 0 ? "no owner can sign in" : owners.map(visibleLine).join(", ")}`,
    ),
  );
  const remaining =
    made === "would" && left.length > 0
      ? ["These bindings would remain. The owners listed can unbind them only while the workspace is open:", ...left]
      : [];
  const closing =
    closings.length === 0
      ? []
      : [
          made === "would"
            ? "These workspaces they made would close, as no topology there would keep an owner who can sign in; `workspace open` opens one again:"
            : "These workspaces they made are closed, as no topology there kept an owner who can sign in; `workspace open` opens one again:",
          ...closings,
        ];
  const head =
    made === "would"
      ? [
          `Removing ${who} stops their token at once.`,
          ...closing,
          moves.length > 0
            ? "The server's owner would take the binding of these topologies, where no topology owner who can sign in would be left:"
            : closings.length > 0
              ? "No other topology moves."
              : "No topology moves: each one they own has another owner who can sign in.",
        ]
      : [
          `Removed ${who}: their token no longer works.`,
          ...closing,
          moves.length > 0
            ? "The server's owner took the binding of these topologies, where no topology owner who can sign in was left:"
            : closings.length > 0
              ? "No other topology moved."
              : "No topology moved.",
        ];
  const unanswered =
    answer.unanswered.length === 0
      ? []
      : [
          `These workspaces did not answer, and may hold more: ${answer.unanswered.map(visibleLine).join(", ")}.`,
          ...(made === "did" ? ["Run person remove again to finish there."] : []),
        ];
  return [...head, ...moves, ...remaining, ...unanswered, ""].join("\n");
}

// How many of a closing workspace's positions have a session heard from in the last day.
function heardText(count: number): string {
  if (count === 0) return "no position has a session heard from in the last day";
  return `${count} position${count === 1 ? "" : "s"} with a session heard from in the last day`;
}
