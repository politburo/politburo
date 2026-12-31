import { readFile } from "node:fs/promises";
import {
  ok,
  type PositionId,
  parseGroupKey,
  parseTeamPath,
  positionId,
  type Result,
  type SendRequest,
  sentAnswer,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { type UsageError, usage } from "../configuration/configuration.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { failKey, isPositionKey, lookUpKeys, POSITION_KEY_MAX_LENGTH } from "../position-key/position-key.ts";
import { errorCode } from "../state/state.ts";
import { minuteLimit, when } from "../time-text/time-text.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox, ownerTokenOnStdin } from "./mailbox.ts";

// `politburo send`: sends a message from the session, or with `--as-person`
// from a person with the owner token, to a position, to one session of a
// position (with `--session`, #360), or to people in the topology. Mail for
// one session goes back to its sender if that session ends before it is
// acked as done, receipt acked or not, so a reply reaches the session that
// asked and no later one. The body comes from exactly one of an option, a
// file or standard input, so a long or awkward body need not pass through a
// shell's quoting, and it is sent exactly as given: nothing is trimmed and
// nothing is re-encoded. A person whose token comes on standard input gives
// the body by an option or a file, since the two would run together.

const OPTIONS = {
  ...MAIL_OPTIONS,
  to: { type: "string" },
  "to-group": { type: "string", multiple: true },
  "to-team": { type: "string", multiple: true },
  "to-session": { type: "string", multiple: true },
  "to-people": { type: "boolean" },
  "to-admins": { type: "boolean" },
  "to-owners": { type: "boolean" },
  session: { type: "string" },
  "collect-within": { type: "string" },
  kind: { type: "string" },
  body: { type: "string" },
  "body-file": { type: "string" },
  reference: { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const SEND_OPTIONS: Options = OPTIONS;

/**
 * What a send to one session is told when the server did not take a value
 * in it. A server from before #360's part 5 takes no session as a
 * recipient, and its strict schema refuses one as it refuses any value it
 * does not know, so the sentence names that case first.
 */
export const SEND_SESSION_REQUEST_INVALID =
  "The server did not take a value in the call, at the path shown: where that path is in to, it may run a version of Politburo from before sends to one session, so send to the position without --session; otherwise check the ids and options given.";

export async function send(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;

  const to = addressee(values);
  if (!to.ok) return failUsage(io, { json, message: to.error.message });
  const within = values["collect-within"];
  const collectWithin = within === undefined ? undefined : minuteLimit(within);
  if (within !== undefined) {
    if (values.to === undefined)
      return failUsage(io, {
        json,
        message: "--collect-within requires --to for one position or --to with --session for one session.",
      });
    if (collectWithin === undefined)
      return failUsage(io, {
        json,
        message: "--collect-within takes 15m through 30d in whole days, hours and minutes, such as 1d12h30m.",
      });
  }
  const multicast = to.value.kind === "group" || to.value.kind === "team" || to.value.kind === "selection";
  if (multicast && values.kind === undefined)
    return failUsage(io, {
      json,
      message: "Give --kind inform or --kind direct with --to-team, --to-group or --to-session.",
    });
  // No grant lets anyone direct a person, so a message to people is an inform unless the caller says otherwise.
  const kind = values.kind ?? (to.value.kind === "person_role" || to.value.kind === "people" ? "inform" : "direct");
  if (kind !== "direct" && kind !== "inform") return failUsage(io, { json, message: "--kind is direct or inform." });
  // Checked before standard input is read, so a usage error never waits on it.
  const given = [values.body, values["body-file"]].filter((source) => source !== undefined).length;
  if (given > 1) {
    return failUsage(io, { json, message: "Give the body once: by --body, --body-file or standard input." });
  }
  if (given === 0 && ownerTokenOnStdin(io, values)) {
    return failUsage(io, {
      json,
      message:
        "Standard input carries the owner token or person token when POLITBURO_OWNER_TOKEN is unset: give the body by --body or --body-file.",
    });
  }
  if (given === 0 && io.stdinIsTerminal) {
    // A terminal would wait, without a word, for an end of input a person rarely thinks to type.
    return failUsage(io, { json, message: "No body: give it by --body, --body-file or standard input." });
  }
  const mailbox = await openMailbox(io, values);
  if (!mailbox.ok) return failUsage(io, { json, message: mailbox.error.message });
  const body = await bodyFrom(io, values);
  if (!body.ok) return failUsage(io, { json, message: body.error.message });
  // An empty message carries nothing, and a standard input closed by mistake would send one.
  if (body.value === "") return failUsage(io, { json, message: "The body is empty: give the message's text." });
  // A key is looked up once, before the request is made, and a lookup that worked says nothing: a session pays for every line.
  let recipient: SendRequest["to"];
  if (to.value.kind === "key") {
    const looked = await lookUpKeys(io, {
      ...mailbox.value,
      keys: [to.value.key],
      // Named whichever way the session was chosen, so the command printed runs in a shell without POLITBURO_POSITION too.
      session: mailbox.value.caller === "session" ? mailbox.value.session.state.position : undefined,
    });
    if (looked.kind === "failed") return failMailCall(io, mailbox.value, { json, failure: looked.failure });
    if (looked.kind === "refused") return failKey(io, { json, code: looked.code, message: looked.message });
    const id = looked.ids.get(to.value.key);
    if (id === undefined) throw new Error("a lookup that found its keys gave no id for one");
    recipient = { kind: "position", position: id };
  } else {
    recipient = to.value;
  }

  const request = {
    // Made once, so every retry of this invocation carries it and the server stores one message.
    commandId: io.newCommandId(),
    topology: mailbox.value.topology,
    to: recipient,
    kind,
    body: body.value,
    ...(collectWithin === undefined ? {} : { collectWithin }),
    ...(values.reference === undefined ? {} : { reference: values.reference }),
  };
  const result = await callRetrying(
    {
      server: mailbox.value.server,
      operation: "send",
      body: request,
      credential: mailbox.value.credential,
      answer: sentAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    const unsupported =
      (recipient.kind === "people" || (recipient.kind === "person_role" && recipient.role === "admin")) &&
      result.kind === "refused" &&
      result.code === "request_invalid" &&
      Array.isArray(result.fields.path) &&
      result.fields.path[0] === "to";
    return failMailCall(io, mailbox.value, {
      json,
      ...(unsupported
        ? {
            sentences: {
              request_invalid:
                "This server has no such addressee. This attempt stored nothing. An earlier attempt may have succeeded. Check sent before sending again. Use --to-owners only if the message should go to the owners.",
            },
          }
        : {}),
      ...(multicast
        ? {
            sentences: {
              request_invalid:
                "Check the address and options. An older server may refuse multicast. Check sent before trying again.",
            },
          }
        : {}),
      failure: result,
      rerun: "may_repeat",
      ...(collectWithin !== undefined
        ? {
            sentences: {
              request_invalid: `Check the address and options. An older server may refuse --collect-within. Check ${mailbox.value.caller === "session" ? "sent" : "with the recipient"} before trying again. Omitting the limit lets mail wait indefinitely.`,
            },
          }
        : recipient.kind === "session"
          ? { sentences: { request_invalid: SEND_SESSION_REQUEST_INVALID } }
          : {}),
    });
  }
  // Each run is a new command id, so a run again is a second message: the line says not to.
  // The id is the server's text, so it is shown with its control characters escaped (#293).
  const message = result.value.message;
  const ids = multicast ? [message, ...result.value.deliveries] : [message];
  const deadline = result.value.collectBy;
  const by = deadline === undefined ? "" : `Receipt due by ${when(deadline)}.\n`;
  return printAnswer(io, {
    text: json ? `${visibleJson(result.value)}\n` : `${ids.map(visibleLine).join("\n")}\n${by}`,
    json,
    taken: {
      said: `the message ${visibleLine(message)} was sent. Do not send it again: running send again sends a second message.`,
      fields: { message },
    },
  });
}

type Addressee = SendRequest["to"] | { readonly kind: "key"; readonly key: string };

function addressee(values: {
  readonly to?: string | undefined;
  readonly "to-group"?: readonly string[] | undefined;
  readonly "to-team"?: readonly string[] | undefined;
  readonly "to-session"?: readonly string[] | undefined;
  readonly "to-people"?: boolean | undefined;
  readonly "to-admins"?: boolean | undefined;
  readonly "to-owners"?: boolean | undefined;
  readonly session?: string | undefined;
  readonly "as-person"?: boolean | undefined;
}): Result<Addressee, UsageError> {
  const owners = values["to-owners"] === true;
  const admins = values["to-admins"] === true;
  const people = values["to-people"] === true;
  const groups = values["to-group"];
  const teams = values["to-team"];
  const selected = values["to-session"];
  if (
    [
      values.to !== undefined,
      owners,
      admins,
      people,
      groups !== undefined,
      teams !== undefined,
      selected !== undefined,
    ].filter(Boolean).length !== 1
  ) {
    return usage(
      "Name the recipient once: --to <position>, --to-team, --to-group, repeated --to-session, --to-people, --to-owners or --to-admins.",
    );
  }
  // A session is one session of a position, so it goes with --to alone.
  if (values.to === undefined && values.session !== undefined) {
    return usage("--session names a session of the position --to names.");
  }
  if (groups !== undefined) {
    const group = parseGroupKey(groups[0] ?? "");
    return groups.length === 1 && group.ok
      ? ok({ kind: "group", group: group.value })
      : usage("Give --to-group once with a group key such as app/builders.");
  }
  if (teams !== undefined) {
    const team = parseTeamPath(teams[0] ?? "");
    return teams.length === 1 && team.ok
      ? ok({ kind: "team", team: team.value })
      : usage("Give --to-team once with a team path.");
  }
  if (selected !== undefined) return selection(selected);
  if (people) return ok({ kind: "people" });
  if (admins) return ok({ kind: "person_role", role: "admin" });
  if (owners) return ok({ kind: "person_role", role: "owner" });
  const given = values.to ?? "";
  // A generation counts the sessions of one position id, and a key an apply removed and added back names a new id
  // whose first session is generation 1 again, so a key with a generation could reach a session that never asked.
  // Told before the generation is read, since no generation goes with a key, whatever it is.
  if (isPositionKey(given) && values.session !== undefined) {
    return usage(sessionNeedsAnId(values["as-person"] === true ? "person" : "session"));
  }
  const generation = generationOf(values.session);
  if (!generation.ok) return generation;
  if (isPositionKey(given)) {
    return given.length <= POSITION_KEY_MAX_LENGTH
      ? ok({ kind: "key", key: given })
      : usage(`--to takes a position key of at most ${POSITION_KEY_MAX_LENGTH} characters.`);
  }
  const position = positionId(given);
  if (!position.ok) {
    return usage(
      "--to takes a position key, such as app/workers-1, or its id: 1 to 64 ASCII letters, digits, '_' and '-'.",
    );
  }
  return ok(
    generation.value === undefined
      ? { kind: "position", position: position.value }
      : { kind: "session", position: position.value, generation: generation.value },
  );
}

function selection(selected: readonly string[]): Result<Addressee, UsageError> {
  if (selected.length > 30) return usage("Give at most 30 sessions with --to-session.");
  const sessions: { readonly position: PositionId; readonly generation: number }[] = [];
  for (const entry of selected) {
    const [id, number, ...extra] = entry.split("@");
    const position = positionId(id ?? "");
    const generation = generationOf(number);
    if (!position.ok || !generation.ok || generation.value === undefined || extra.length > 0)
      return usage("--to-session takes ID@GENERATION from one line of positions.");
    if (sessions.some((session) => session.position === position.value))
      return usage("Name each position only once with --to-session.");
    sessions.push({ position: position.value, generation: generation.value });
  }
  return ok({ kind: "selection", sessions });
}

/**
 * The id and the generation are safe together only when both come from one
 * line: a generation held from an old message beside the id `positions` gives
 * now could name a new position's session, if its key was removed and added
 * back. A person lists positions with `positions --as-person`.
 */
function sessionNeedsAnId(caller: "session" | "person"): string {
  const positions = caller === "person" ? "positions --as-person" : "positions";
  return `--session goes with the position's id in --to, not its key: a key removed and added back names a new position, whose first session is generation 1 again. Give the id and the generation from the same line: read's from: line for a reply, or a line of ${positions}.`;
}

// A session's generation, which read names beside a sender and positions beside each position it lists.
function generationOf(given: string | undefined): Result<number | undefined, UsageError> {
  if (given === undefined) return ok(undefined);
  const generation = /^[1-9][0-9]*$/.test(given) ? Number(given) : Number.NaN;
  return Number.isSafeInteger(generation)
    ? ok(generation)
    : usage(
        "--session takes a session's generation, a whole number from 1, which read gives beside a sender and positions beside a position.",
      );
}

/** The body from `--body`, `--body-file` or standard input, whichever was given, as UTF-8 text exactly. */
async function bodyFrom(
  io: PrintingIo,
  values: { readonly body?: string | undefined; readonly "body-file"?: string | undefined },
): Promise<Result<string, UsageError>> {
  if (values.body !== undefined) return ok(values.body);
  let bytes: Uint8Array;
  const file = values["body-file"];
  if (file === undefined) {
    bytes = await io.stdin();
  } else {
    try {
      bytes = await readFile(file);
    } catch (error) {
      // The path is not repeated: it was given as an argument.
      return usage(`The body file cannot be read (${errorCode(error)}).`);
    }
  }
  const text = utf8Text(bytes);
  return text === undefined
    ? usage(`The body ${file === undefined ? "on standard input" : "file"} is not UTF-8 text.`)
    : ok(text);
}
