import { readFile } from "node:fs/promises";
import { ok, positionId, type Result, type SendRequest, sentAnswer } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { type UsageError, usage } from "../configuration/configuration.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { failKey, isPositionKey, lookUpKeys, POSITION_KEY_MAX_LENGTH } from "../position-key/position-key.ts";
import { errorCode } from "../state/state.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox, ownerTokenOnStdin } from "./mailbox.ts";

// `politburo send`: sends a message from the session, or with `--as-person`
// from a person with the owner token, to a position or to the topology's
// owners. The body comes from exactly one of an option, a
// file or standard input, so a long or awkward body need not pass through a
// shell's quoting, and it is sent exactly as given: nothing is trimmed and
// nothing is re-encoded. A person whose token comes on standard input gives
// the body by an option or a file, since the two would run together.

const OPTIONS = {
  ...MAIL_OPTIONS,
  to: { type: "string" },
  "to-owners": { type: "boolean" },
  kind: { type: "string" },
  body: { type: "string" },
  "body-file": { type: "string" },
  reference: { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const SEND_OPTIONS: Options = OPTIONS;

export async function send(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;

  const to = addressee(values);
  if (!to.ok) return failUsage(io, { json, message: to.error.message });
  // No grant lets anyone direct a person, so a message to the owners is an inform unless the caller says otherwise.
  const kind = values.kind ?? (values["to-owners"] === true ? "inform" : "direct");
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
        "Standard input carries the owner token when POLITBURO_OWNER_TOKEN is unset: give the body by --body or --body-file.",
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
    return failMailCall(io, mailbox.value, { json, failure: result, rerun: "may_repeat" });
  }
  // Each run is a new command id, so a run again is a second message: the line says not to.
  // The id is the server's text, so it is shown with its control characters escaped (#293).
  const message = result.value.message;
  return printAnswer(io, {
    text: json ? `${visibleJson(result.value)}\n` : `${visibleLine(message)}\n`,
    json,
    taken: {
      said: `the message ${visibleLine(message)} was sent. Do not send it again: running send again sends a second message.`,
      fields: { message },
    },
  });
}

function addressee(values: {
  readonly to?: string | undefined;
  readonly "to-owners"?: boolean | undefined;
}): Result<SendRequest["to"] | { readonly kind: "key"; readonly key: string }, UsageError> {
  const owners = values["to-owners"] === true;
  if ((values.to === undefined) === !owners) {
    return usage("Name the recipient once: --to <position> or --to-owners.");
  }
  if (owners) return ok({ kind: "person_role", role: "owner" });
  const given = values.to ?? "";
  if (isPositionKey(given)) {
    return given.length <= POSITION_KEY_MAX_LENGTH
      ? ok({ kind: "key", key: given })
      : usage(`--to takes a position key of at most ${POSITION_KEY_MAX_LENGTH} characters.`);
  }
  const position = positionId(given);
  return position.ok
    ? ok({ kind: "position", position: position.value })
    : usage("--to takes a position key, such as app/workers-1, or its id: 1 to 64 ASCII letters, digits, '_' and '-'.");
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
