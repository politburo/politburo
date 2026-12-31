import {
  listedUnackedAnswer,
  ok,
  type Result,
  receivedAnswer,
  type TopologyName,
  unreachable,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { type Credential, callRetrying } from "../client/client.ts";
import { type Server, type UsageError, usage } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { type CallFailure, failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import {
  alsoSent,
  cursorOf,
  type Mail,
  mailInOrder,
  type Notice,
  type Returned,
  receiptGuidance,
} from "../notice/notice.ts";
import { printAnswer } from "../output/output.ts";
import { reportInAgainAs } from "../refusal/refusal.ts";
import { keepCursor } from "../state/state.ts";
import { callerOf, failMailCall, MAIL_OPTIONS, type Mailbox, openMailbox } from "./mailbox.ts";

// `politburo inbox`: lists the notices in the session's mailbox after its
// saved cursor, without waiting, and the returns of mail it sent, each in
// its place among them. It reads; `listen` owns the cursor, so the
// cursor is kept only when asked, with `--advance`. With `--unread` it lists
// every notice in the mailbox this session has not acked receipt of, past
// the saved cursor too, and `--all` marks those among what it lists (#523).
// With `--as-person` it
// lists a person's mailbox after `--after`, 0 when absent, and says the
// cursor to pass next: a person keeps no state, so the cursor is theirs.

const OPTIONS = {
  ...MAIL_OPTIONS,
  advance: { type: "boolean" },
  all: { type: "boolean" },
  unread: { type: "boolean" },
  after: { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const INBOX_OPTIONS: Options = OPTIONS;

/**
 * The most receives one inbox makes: ten pages of at most 100 notices. It
 * stops sooner at a page that is empty; at the bound it says more may wait.
 */
export const INBOX_RECEIVES_MAX = 10;

export async function inbox(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  const start = startOf(values);
  if (!start.ok) return failUsage(io, { json, message: start.error.message });
  const mailbox = await openMailbox(io, values);
  if (!mailbox.ok) return failUsage(io, { json, message: mailbox.error.message });
  const { server, topology, credential } = mailbox.value;
  if (values.unread === true && mailbox.value.caller === "session") return unread(io, { mailbox: mailbox.value, json });

  const notices: Notice[] = [];
  const returns: Returned[] = [];
  // Whether the server gives returns at all: one before #259 gives no key, and then JSON says nothing of them.
  let readsReturns = false;
  const from = start.value ?? (mailbox.value.caller === "session" ? mailbox.value.session.state.cursor : 0);
  let next = from;
  let more = false;
  for (let receives = 1; ; receives += 1) {
    const result = await callRetrying(
      {
        server,
        operation: "receive",
        body: { topology, after: next },
        credential,
        answer: receivedAnswer,
      },
      io.sleep,
    );
    // What was received before a failure is not printed: the cursor did not move, and inbox again shows it.
    if (result.kind !== "ok") return failMailCall(io, mailbox.value, { json, failure: result });
    notices.push(...result.value.notices);
    if (result.value.returns !== undefined) {
      readsReturns = true;
      returns.push(...result.value.returns);
    }
    next = result.value.next;
    if (result.value.notices.length === 0 && (result.value.returns ?? []).length === 0) break;
    if (receives === INBOX_RECEIVES_MAX) {
      more = true;
      break;
    }
  }

  // `--all` lists acked mail too, so it marks what this session has not acked; a server from before #523 cannot say.
  const marks =
    values.all === true && notices.length > 0 && mailbox.value.caller === "session"
      ? await listUnacked(io, { server, topology, credential, through: next })
      : undefined;
  // A stop or a refusal ends it, as any call of the session's would; a fault or a network failure costs only the
  // marks, so the mail already received is listed unmarked, as a server that cannot say leaves it.
  const unlisted = marks?.kind === "failed" ? passing(marks.failure) : undefined;
  if (marks?.kind === "failed" && unlisted === undefined)
    return failMailCall(io, mailbox.value, { json, failure: marks.failure });
  const unacked = marks?.kind === "listed" ? new Set(marks.notices.map((notice) => notice.delivery)) : undefined;
  // Not printed, the notices are not seen, so no cursor is kept past them.
  const printed = await printAnswer(io, {
    text: json
      ? `${visibleJson({
          ...(readsReturns ? { notices, returns, next, more } : { notices, next, more }),
          ...(unacked === undefined ? {} : { unacked: [...unacked] }),
        })}\n`
      : mailInOrder(notices, returns)
          .map((mail) => inboxLine(mail, unacked))
          .join(""),
    json,
  });
  if (printed !== EXIT.ok) return printed;
  if (mailbox.value.caller === "person") {
    // A person keeps no state, so the cursor to read on from is told, whether more may wait or not.
    if (!json) {
      io.stderr(
        more
          ? `politburo: more mail may wait after cursor ${next}: inbox stops after ${INBOX_RECEIVES_MAX} pages. Run inbox --as-person --after ${next} to read on.\n`
          : `politburo: next cursor ${next}: run inbox --as-person --after ${next} to list only mail that comes after this.\n`,
      );
    }
    return EXIT.ok;
  }
  const { home, state } = mailbox.value.session;
  // The lines on standard error come after the cursor is kept, so a session
  // replaced meanwhile is told only to stop, never first that no mail waits.
  const hints = (): void => {
    if (marks?.kind === "unknown" && !json) {
      io.stderr(
        "politburo: this server cannot say which deliveries this session has not acked, so none is marked not-acked: take up only those this session has not yet acked as done.\n",
      );
    }
    if (unlisted !== undefined) {
      const why = unlisted.kind === "fault" ? `the server failed: ${unlisted.reason}` : unlisted.reason;
      io.stderr(
        json
          ? `${JSON.stringify({ warning: { code: "unacked_not_listed", reason: why } })}\n`
          : `${visibleLine(`politburo: which deliveries this session has not acked could not be listed (${why}), so none is marked not-acked: run inbox --all again to see them marked, or inbox --unread.`)}\n`,
      );
    }
    if (notices.length === 0 && returns.length === 0 && !json) {
      // On standard error, so a script that reads the notice lines from standard output still reads none.
      io.stderr(
        values.all === true
          ? "politburo: no mail: this mailbox has had no delivery.\n"
          : `politburo: no mail after cursor ${from}. inbox --all lists every delivery from the start, those already acked too.\n`,
      );
    }
    if (more && !json) {
      // `--all` reads from 0 whatever the saved cursor, so neither reading on nor keeping the cursor follows from it.
      // Below the saved cursor, inbox without --all cannot reach what lies between, so the line says so (#259).
      const saved = state.cursor;
      const then =
        values.all === true
          ? next < saved
            ? `Run inbox without --all to read after the saved cursor, ${saved}: no inbox lists the mail between cursor ${next} and it, which the saved cursor is past; enrol or join again lists the open mail among it from the oldest not yet done.`
            : "Run inbox without --all to read from the saved cursor."
          : values.advance === true
            ? "Run inbox again to read on."
            : "Run inbox --advance to keep the cursor past them, then run it again.";
      io.stderr(
        `politburo: more mail may wait after cursor ${next}: inbox stops after ${INBOX_RECEIVES_MAX} pages. ${then}\n`,
      );
    }
  };
  if (values.advance !== true) {
    hints();
    return EXIT.ok;
  }
  const kept = await keepCursor({ home, state, cursor: next });
  switch (kept.kind) {
    case "kept":
      hints();
      return EXIT.ok;
    case "replaced":
      return failCall(io, { json, failure: { kind: "stop", code: "session_replaced" }, caller: "session" });
    case "not_kept":
      io.stderr(
        json
          ? `${JSON.stringify({ error: { code: "state_not_kept", reason: kept.reason } })}\n`
          : `politburo: the notices were listed, but the cursor could not be kept (${kept.reason}). Run inbox --advance again, or ${reportInAgainAs(io.cli)}.\n`,
      );
      return EXIT.fault;
    default:
      return unreachable(kept);
  }
}

/**
 * The cursor to list from that the options name, or `undefined` for a
 * session's saved one, and the options that do not go together. A person
 * lists from `--after`, 0 when absent, and keeps nothing, so `--advance` and
 * `--all` are a session's; `--after` is a person's, since a session's
 * cursor is the one it keeps.
 */
function startOf(values: {
  readonly "as-person"?: boolean | undefined;
  readonly advance?: boolean | undefined;
  readonly all?: boolean | undefined;
  readonly unread?: boolean | undefined;
  readonly after?: string | undefined;
}): Result<number | undefined, UsageError> {
  if (callerOf(values) === "person") {
    if (values.advance === true || values.all === true || values.unread === true) {
      return usage(
        "--advance, --all and --unread are a session's, which keeps a cursor and acks: a person keeps none, and lists from --after, 0 when absent.",
      );
    }
    if (values.after === undefined) return ok(0);
    // Digits only, so `1e3`, `0x10` or ` 7` is not read as a number; not repeated, since it was given as an argument.
    const after = /^[0-9]+$/.test(values.after) ? Number(values.after) : Number.NaN;
    return Number.isSafeInteger(after)
      ? ok(after)
      : usage("--after takes a cursor: a whole number of 0 or more, as inbox prints.");
  }
  if (values.after !== undefined) {
    return usage("--after is for --as-person: a session lists from its saved cursor, or from the start with --all.");
  }
  // Reading from the start and keeping where it ended could move the cursor `listen` relies on.
  if (values.all === true && values.advance === true) {
    return usage("--all reads from the start and keeps no cursor: give it without --advance.");
  }
  // --unread reads the whole mailbox by acks, not by a cursor, so none of the cursor's options goes with it.
  if (values.unread === true && (values.all === true || values.advance === true)) {
    return usage("--unread lists every notice not acked, whatever the cursor: give it without --all or --advance.");
  }
  return ok(values.all === true ? 0 : undefined);
}

// A notice as `<delivery> <message> <cursor>`, and a return with the word
// `returned` after its cursor, so a script that reads three fields still reads
// a notice's line as before and can tell a return by its fourth.
// `--all` marks a notice this session has not acked receipt of with `not-acked` there.
function inboxLine(mail: Mail, unacked?: ReadonlySet<string>): string {
  const { delivery, message } = mail.kind === "notice" ? mail.notice : mail.returned;
  const mark = mail.kind === "returned" ? " returned" : unacked?.has(delivery) === true ? " not-acked" : "";
  const others =
    mail.kind === "notice" && mail.notice.otherRecipients !== undefined
      ? ` ${alsoSent(mail.notice.otherRecipients)}`
      : "";
  // The delivery and message are the server's text, so a control in them is escaped as listen escapes it.
  const by =
    mail.kind === "notice" && mail.notice.collectBy !== undefined ? ` ${receiptGuidance(mail.notice.collectBy)}` : "";
  return `${visibleLine(`${delivery} ${message} ${cursorOf(mail)}${mark}${others}${by}`)}\n`;
}

/** A failure that may pass, a fault or the network's, which costs `--all` only its marks; any other ends it. */
function passing(failure: CallFailure): Extract<CallFailure, { kind: "fault" | "network" }> | undefined {
  return failure.kind === "fault" || failure.kind === "network" ? failure : undefined;
}

type Unacked =
  | { readonly kind: "listed"; readonly notices: readonly Notice[] }
  | { readonly kind: "unknown" }
  | { readonly kind: "failed"; readonly failure: CallFailure };

/**
 * Every notice from the start through `through` whose receipt the session
 * bound now has not acked, page after page until the server says no more
 * waits: unlike `receive`'s ten pages, it has no bound, since a notice
 * missed past the bound is the one this read is for (#523). A server from
 * before #523 has no route, which is `unknown`.
 */
async function listUnacked(
  io: PrintingIo,
  given: {
    readonly server: Server;
    readonly topology: TopologyName;
    readonly credential: Credential;
    readonly through: number;
  },
): Promise<Unacked> {
  const notices: Notice[] = [];
  for (let after = 0; ; ) {
    const result = await callRetrying(
      {
        server: given.server,
        operation: "list_unacked",
        body: { topology: given.topology, after, through: given.through },
        credential: given.credential,
        answer: listedUnackedAnswer,
      },
      io.sleep,
    );
    if (result.kind !== "ok") {
      return result.kind === "refused" && result.code === "route_unknown"
        ? { kind: "unknown" }
        : { kind: "failed", failure: result };
    }
    notices.push(...result.value.notices);
    if (!result.value.more) return { kind: "listed", notices };
    after = result.value.next;
  }
}

/** `inbox --unread`: the whole mailbox's notices this session has not acked receipt of, past the saved cursor too. */
async function unread(
  io: PrintingIo,
  given: { readonly mailbox: Extract<Mailbox, { caller: "session" }>; readonly json: boolean },
): Promise<ExitCode> {
  const { server, topology, credential } = given.mailbox;
  const listed = await listUnacked(io, { server, topology, credential, through: Number.MAX_SAFE_INTEGER });
  if (listed.kind === "failed") return failMailCall(io, given.mailbox, { json: given.json, failure: listed.failure });
  if (listed.kind === "unknown") {
    io.stderr(
      given.json
        ? `${JSON.stringify({ error: { code: "route_unknown" } })}\n`
        : "politburo: this server cannot list the mail this session has not acked, which came with #523. inbox --all lists every delivery from the start, those already acked too.\n",
    );
    return EXIT.refused;
  }
  const printed = await printAnswer(io, {
    text: given.json
      ? `${visibleJson({ notices: listed.notices })}\n`
      : listed.notices.map((notice) => inboxLine({ kind: "notice", notice })).join(""),
    json: given.json,
  });
  if (printed !== EXIT.ok) return printed;
  if (listed.notices.length === 0 && !given.json) {
    io.stderr("politburo: no mail this session has not acked receipt of.\n");
  }
  return EXIT.ok;
}
