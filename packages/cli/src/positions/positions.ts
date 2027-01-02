import {
  type Addressing,
  CONTACT_GRANULARITY,
  LISTENER_WINDOW,
  type ListedPositionsAnswer,
  listedPositionsAnswer,
  type MailWatchAnswer,
  PRESENCE_WINDOW,
  TELL_AFTER,
  unreachable,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { callerOf, failMailCall, MAIL_OPTIONS, openMailbox } from "../mail/mailbox.ts";
import { printAnswer } from "../output/output.ts";
import { age, when } from "../time-text/time-text.ts";

const OPTIONS = { ...MAIL_OPTIONS, waiting: { type: "boolean" } } as const;

/** The options the command parses, which its help is made from. */
export const POSITIONS_OPTIONS: Options = OPTIONS;

// `politburo positions`: the positions of a topology, each with its binding,
// when its session was last heard from and whether it is present, as the
// server judged it at its own time. An enrolled session lists those of its
// own topology it may send to, its own included, each saying how it may
// address it; with `--as-person` an owner lists every position of the
// topology named, each with its unread mail and whether a listener asks, and
// with `--waiting` only those whose mail waits with nobody listening (#309).
// It pages through `list_positions` from the start, up to a bound, and the
// filter reads the server's own mark, so the list and the filter never differ.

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
  const waiting = options.value.waiting === true;
  // Judged from the options before the mailbox opens, which for a session would refuse first and name a session's ways.
  if (waiting && callerOf(options.value) !== "person") {
    return failUsage(io, {
      json,
      message: "--waiting is for --as-person: a topology owner's list is the one that says whose mail waits.",
    });
  }
  const acting = await openMailbox(io, options.value);
  if (!acting.ok) return failUsage(io, { json, message: acting.error.message });
  const { server, credential, topology } = acting.value;

  const listed: Position[] = [];
  const groups: NonNullable<ListedPositionsAnswer["groups"]>[number][] = [];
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
    if (!waiting && pages === 1 && callerOf(options.value) === "person") groups.push(...(result.value.groups ?? []));
    next = result.value.next;
    if (!result.value.more) break;
    if (pages === POSITIONS_PAGES_MAX) {
      more = true;
      break;
    }
  }

  // A server from before #256 sends an owner no `mail`, and a row without it says nothing of whether its mail waits:
  // read as not waiting, it would give an all-clear the server never gave.
  if (waiting && listed.some((position) => position.mail === undefined)) {
    const message =
      "this server does not report whose mail waits, so --waiting cannot say: list the positions without it.";
    io.stderr(
      json ? `${JSON.stringify({ error: { code: "mail_not_reported", message } })}\n` : `politburo: ${message}\n`,
    );
    return EXIT.refused;
  }

  const now = io.now();
  // The server's mark, never one worked out here, so `--waiting` lists exactly the lines the whole list marks.
  const shown = waiting ? listed.filter((position) => position.mail?.unattended === true) : listed;
  const text = json
    ? `${visibleJson({ positions: shown, next, more, ...(groups.length === 0 ? {} : { groups }) })}\n`
    : waiting && shown.length === 0
      ? // Past the page bound the rest was never read, so the line says only what was.
        `${more ? `No position in the first ${POSITIONS_PAGES_MAX} pages has` : "No position has"} mail waiting with nobody listening.\n${noneWaitingYet({ listed, now, more })}`
      : [
          ...shown.map((position) => `${lineOf(position, now)}\n`),
          ...groups.map(
            ({ key, role, ceiling }) => `Group ${visibleLine(key)} · role ${visibleLine(role)} · up to ${ceiling}\n`,
          ),
        ].join("");
  const printed = await printAnswer(io, { text, json });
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
// it, or for an owner how many deliveries it made in the last day, whether its
// mail is read and, for a drain with no session present, that an owner may end
// it; last, for an owner, the link its session gave, where it gave one.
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
        : [
            `draining for ${age(now - position.drainingSince)}, since ${when(position.drainingSince)}`,
            ...drainEndText(position.drainEndsBy, now),
          ];
  const present = position.present ? "present" : "not present";
  // An owner is told how to end a drain whose session is not there to hand over: it is waited for until one is.
  const endable =
    position.mail !== undefined &&
    position.retiredIn === undefined &&
    position.drainingSince !== undefined &&
    !position.present
      ? ["no session present to hand over: a topology owner may end its drain with `end-drain`"]
      : [];
  const heard =
    position.lastHeardAt === undefined
      ? "never heard from"
      : `last heard ${age(now - position.lastHeardAt)} ago at ${when(position.lastHeardAt)}`;
  const addressed = position.addressing === undefined ? [] : [addressingText(position.addressing)];
  const mail = position.mail === undefined ? [] : mailText(position, position.mail, now);
  // The count its day's send limit judges, which only an owner is given, and a server before #381's step 4 gives none.
  const sent = position.sentInDay === undefined ? [] : [sentText(position.sentInDay)];
  // The session's own web address, which only an owner is given: a session's text, so shown escaped (#309).
  const link = position.link === undefined ? [] : [`link ${visibleLine(position.link)}`];
  return [...named, bound, ...draining, present, heard, ...addressed, ...sent, ...mail, ...endable, ...link].join("  ");
}

/**
 * How many deliveries a position made to positions in the last 24 hours, as
 * its day's send limit counts them, so an owner can see a slow ring of
 * positions that no limit ends (#381).
 */
function sentText(count: number): string {
  if (count === 0) return "no deliveries sent in the last day";
  return `${count} ${count === 1 ? "delivery" : "deliveries"} sent in the last day`;
}

/**
 * When a drain the apply gave a limit expires, as the server gives it to a
 * session and an owner alike (#297). Past its end, the server expires it at its next alarm or call, so
 * the line says the limit passed rather than a time that has gone.
 */
function drainEndText(drainEndsBy: number | undefined, now: number): readonly string[] {
  if (drainEndsBy === undefined) return [];
  return drainEndsBy < now
    ? [`its limit passed ${age(now - drainEndsBy)} ago at ${when(drainEndsBy)}, so it expires`]
    : [`expiring in ${age(drainEndsBy - now)}, at ${when(drainEndsBy)}`];
}

/**
 * What an owner's line says of a position's mail: how much waits unread and
 * since when, when its binding last asked for mail, whether it listens, and,
 * last, the mark an owner should look for, which names mail waiting or, with
 * none unread, a lapse that stands until an ask, and says what to do: a session
 * still present whose listener is gone is told to listen, and one gone is
 * opened again (#309).
 */
function mailText(position: Position, mail: MailWatchAnswer, now: number): readonly string[] {
  const unread =
    mail.oldestUnreadAt === undefined
      ? "no unread mail"
      : `${mail.unread} unread, oldest ${age(now - mail.oldestUnreadAt)} ago`;
  const asked =
    mail.lastAskedAt === undefined
      ? "never asked for mail"
      : `last asked ${age(now - mail.lastAskedAt)} ago at ${when(mail.lastAskedAt)}`;
  const listening = mail.listening ? "listening" : "not listening";
  return [
    unread,
    ...(mail.takenUnfinished === undefined || mail.takenUnfinished === 0
      ? []
      : [
          `${mail.takenUnfinished} taken but unfinished. This mail will not go back. The sender may need to send again.`,
        ]),
    ...(mail.earliestCollectBy === undefined ? [] : [`earliest receipt due by ${when(mail.earliestCollectBy)}`]),
    asked,
    listening,
    ...(mail.unattended ? [`${unattendedMark(mail)}: ${unattendedText(position)}`] : []),
  ];
}

// A lapse can stand even after new mail arrives. Only the server knows
// which reason applies. Older servers give just the unattended mark.
function unattendedMark(mail: MailWatchAnswer): string {
  switch (mail.reason) {
    case "lapse":
      return "no listener asked since its mail lapsed";
    case "unread_without_listener":
      return "mail waiting, no listener";
    case undefined:
      return "mail needs attention";
    default:
      return unreachable(mail.reason);
  }
}

/**
 * What an empty `--waiting` list adds: when a position would be listed, and,
 * where mail waits now but has not been marked, how much and for how long, so
 * an all-clear does not read as no mail at all (#373). The minutes are the
 * server's gap, a presence window and a contact's granularity, which the mark
 * is read from, so the line moves with them; a list that stopped at its last
 * page counts only the pages it read, and says so as the line above it does.
 */
function noneWaitingYet(given: {
  readonly listed: readonly Position[];
  readonly now: number;
  readonly more: boolean;
}): string {
  const { listed, now, more } = given;
  const gap = Math.round((PRESENCE_WINDOW + CONTACT_GRANULARITY) / 60_000);
  const listening = Math.round(LISTENER_WINDOW / 60_000);
  const lapse = Math.round(TELL_AFTER / 60_000);
  const rule = `A position is listed once its mail has waited about ${gap} minutes and no listener has asked for about ${listening}. Once it has been listed for about ${lapse} minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; mail a new session leaves unread can list it again as the sentence before says.\n`;
  const since = listed.flatMap((position) =>
    position.mail?.oldestUnreadAt === undefined ? [] : [position.mail.oldestUnreadAt],
  );
  if (since.length === 0) return rule;
  const holding = since.length === 1 ? "1 position" : `${since.length} positions`;
  const where = more ? ` in the first ${POSITIONS_PAGES_MAX} pages` : "";
  const has = since.length === 1 ? "has" : "have";
  return `${rule}${holding}${where} ${has} unread mail now, the oldest for ${age(now - Math.min(...since))}.\n`;
}

/** What a person can do for a position whose mail waits with nobody listening. */
function unattendedText(position: Position): string {
  // An older server can mark a receipt as waiting even when nothing can go back.
  if (position.retiredIn !== undefined)
    return position.mail?.takenUnfinished === undefined || position.mail.unread === 0
      ? "it is retired"
      : "it is retired: `end-drain` with its id returns any mail a cut-off end left";
  if (position.generation === undefined) return "no session holds it, give it one with an invite";
  if (position.present) return "its session is present, tell it to listen";
  // A drain's line goes on to name end-drain, so this names the other way out, which hands its work over.
  return position.drainingSince === undefined
    ? "its session is not present, open it again"
    : "its session is not present, open it again to hand over";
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
