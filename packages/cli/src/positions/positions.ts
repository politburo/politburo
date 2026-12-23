import {
  type Addressing,
  type ListedPositionsAnswer,
  listedPositionsAnswer,
  type MailWatchAnswer,
  unreachable,
} from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox } from "../mail/mailbox.ts";
import { printAnswer } from "../output/output.ts";
import { when } from "../person/issue-code.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";

const OPTIONS = MAIL_OPTIONS;

/** The options the command parses, which its help is made from. */
export const POSITIONS_OPTIONS: Options = OPTIONS;

// `politburo positions`: the positions of a topology, each with its binding,
// when its session was last heard from and whether it is present, as the
// server judged it at its own time. An enrolled session lists those of its
// own topology it may send to, its own included, each saying how it may
// address it; with `--as-person` an owner lists every position of the
// topology named, each with its unread mail and whether a listener asks. It pages through `list_positions` from the start, up to a
// bound.

/**
 * The most pages one run lists: ten of at most 100 positions. It stops
 * sooner at a page that says no more follow; at the bound it says more may.
 */
export const POSITIONS_PAGES_MAX = 10;

type Position = ListedPositionsAnswer["positions"][number];

export async function positions(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const acting = await openMailbox(io, options.value);
  if (!acting.ok) return failUsage(io, { json, message: acting.error.message });
  const { server, credential, topology } = acting.value;

  const listed: Position[] = [];
  let next = 0;
  let more = false;
  for (let pages = 1; ; pages += 1) {
    const result = await callRetrying(
      {
        server,
        operation: "list_positions",
        body: { topology, after: next },
        credential,
        answer: listedPositionsAnswer,
      },
      io.sleep,
    );
    if (result.kind !== "ok") return failMailCall(io, acting.value, { json, failure: result });
    listed.push(...result.value.positions);
    next = result.value.next;
    if (!result.value.more) break;
    if (pages === POSITIONS_PAGES_MAX) {
      more = true;
      break;
    }
  }

  const now = io.now();
  const printed = await printAnswer(io, {
    text: json
      ? `${visibleJson({ positions: listed, next, more })}\n`
      : listed.map((position) => `${lineOf(position, now)}\n`).join(""),
    json,
  });
  if (printed !== EXIT.ok) return printed;
  if (more && !json) {
    io.stderr(
      `politburo: more positions may follow: positions stops after ${POSITIONS_PAGES_MAX} pages of the server's.\n`,
    );
  }
  return EXIT.ok;
}

// One position: key, team, role and id, each with its control characters
// shown, since they are text from the server; then its binding, whether it
// drains and since when or retired in which version, presence
// and when it was last heard from; then, for a session, how it may address
// it, or for an owner whether its mail is read and, for a drain with no
// session present, that an owner may end it.
function lineOf(position: Position, now: number): string {
  const named = [position.key, `team ${position.team}`, `role ${position.role}`, `id ${position.id}`].map(visibleLine);
  const bound = position.generation === undefined ? "unbound" : `generation ${position.generation}`;
  // A draining position no apply holds: its session may still hand its work over to a supervisor. A retired
  // one's drain has ended, and nothing more can be done as it; only an owner is told of it.
  const draining =
    position.retiredIn !== undefined
      ? [`retired at topology version ${position.retiredIn}`]
      : position.drainingSince === undefined
        ? []
        : [`draining for ${age(now - position.drainingSince)}, since ${when(position.drainingSince)}`];
  const present = position.present ? "present" : "not present";
  // An owner is told how to end a drain whose session is not there to hand over: it is waited for until one is.
  const endable =
    position.mail !== undefined &&
    position.retiredIn === undefined &&
    position.drainingSince !== undefined &&
    !position.present
      ? ["no session present to hand over: an owner may end its drain with `end-drain`"]
      : [];
  const heard =
    position.lastHeardAt === undefined
      ? "never heard from"
      : `last heard ${age(now - position.lastHeardAt)} ago at ${when(position.lastHeardAt)}`;
  const addressed = position.addressing === undefined ? [] : [addressingText(position.addressing)];
  const mail = position.mail === undefined ? [] : mailText(position.mail, now);
  return [...named, bound, ...draining, present, heard, ...addressed, ...mail, ...endable].join("  ");
}

/**
 * What an owner's line says of a position's mail: how much waits unread and
 * since when, when its binding last asked for mail, whether it listens, and,
 * last, the mark an owner should look for.
 */
function mailText(mail: MailWatchAnswer, now: number): readonly string[] {
  const unread =
    mail.oldestUnreadAt === undefined
      ? "no unread mail"
      : `${mail.unread} unread, oldest ${age(now - mail.oldestUnreadAt)} ago`;
  const asked =
    mail.lastAskedAt === undefined
      ? "never asked for mail"
      : `last asked ${age(now - mail.lastAskedAt)} ago at ${when(mail.lastAskedAt)}`;
  const listening = mail.listening ? "listening" : "not listening";
  return [unread, asked, listening, ...(mail.unattended ? ["mail waiting, no listener"] : [])];
}

/** How a session may address a position, as its line says it. */
function addressingText(addressing: Addressing): string {
  switch (addressing) {
    case "self":
      return "this session";
    case "direct":
      return "may direct";
    case "message":
      return "may message";
    default:
      return unreachable(addressing);
  }
}

/**
 * A time since, in whole seconds under two minutes, minutes under two hours,
 * hours under two days, and days after. Never negative: the server's clock
 * may be a little ahead of this one, so a contact can seem to come from the
 * future.
 */
export function age(milliseconds: number): string {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
