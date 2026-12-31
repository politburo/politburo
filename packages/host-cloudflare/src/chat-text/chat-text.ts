import {
  type LapseTelling,
  type SendLimitTelling,
  type Telling,
  type ToldAddressee,
  type ToldPosition,
  type ToldRefusal,
  type ToldWake,
  unreachable,
} from "@politburo/core";
import type { WorkspaceId } from "../workspace-id/workspace-id.ts";

// A telling as a chat channel shows it (#448): what happened first, in bold,
// one line for each position or limit, what to do, and where, last. It is
// written from the telling's own facts, not from the core's `text`, which
// stays one line of plain text for a channel that shows no formatting. The
// marks are the few the common chat services share, as Slack's page on
// formatting gives them (read 26 Dec 2026): `*bold*`, a backtick for code, a
// line break, `•` for a list, `<address|words>` for a link, and emoji as
// Unicode characters, so where a service knows none of them the text still
// reads. Nothing a team chose can format or link: `&`, `<` and `>` are
// escaped in every value, and a link is made only from a session's link,
// which its own check passed, holding no `|` and within a bound.

/** The most lines of a kind a telling's chat text names: ten, then "and 3 more", so a bad day fits a phone. */
export const CHAT_LINES_NAMED = 10;

/**
 * The longest session link the chat text makes a link of: 300 characters,
 * as the core's line shows at most. A longer one is left out, so with
 * {@link CHAT_LINES_NAMED} the text has a bound well inside what a chat
 * service takes, though a link of 2048 characters checks and each `&` in it
 * is written as five.
 */
export const CHAT_LINK_MAX_LENGTH = 300;

/**
 * A telling as a chat channel shows it, at `now`, for the workspace where
 * the host knows its name. The minute's limit, which nearly always means a
 * loop, leads with 🛑; any other limit, which may be ordinary work, with ⚠️;
 * mail nobody is reading with 📬. The workspace and the topology are the
 * last line, in code: `acme / build`, or the topology alone where the host
 * could not read the workspace's name.
 */
export function chatText(
  telling: Telling,
  at: { readonly workspace: WorkspaceId | undefined; readonly now: number },
): string {
  const where = at.workspace === undefined ? telling.topology : `${at.workspace} / ${telling.topology}`;
  const lines = linesOf(telling, at.now);
  return [...lines, `\`${escaped(where)}\``].join("\n");
}

function linesOf(telling: Telling, now: number): readonly string[] {
  switch (telling.kind) {
    case "lapse":
      return lapseLines(telling, now);
    case "standing_join":
      return [escaped(telling.text)];
    case "send_limit":
      return limitLines(telling);
    default:
      return unreachable(telling);
  }
}

function lapseLines(telling: LapseTelling, now: number): readonly string[] {
  const count = telling.positions.length;
  const what = count === 1 ? "1 position has" : `${count} positions have`;
  return [
    `📬 *${what} mail nobody is reading*`,
    ...atMost(telling.positions.map((position) => positionLine(position, now))),
  ];
}

function positionLine(position: ToldPosition, now: number): string {
  const mail =
    position.unread === 0
      ? "nothing unread now"
      : position.unreadSince === undefined
        ? `${position.unread} unread`
        : position.unread === 1
          ? `1 unread, for ${timeInWords(now - position.unreadSince)}`
          : `${position.unread} unread, the oldest for ${timeInWords(now - position.unreadSince)}`;
  const session = position.present
    ? "At work, but not asking for its mail"
    : position.lastHeardAt === undefined
      ? "Not heard from yet; it may be waiting for you"
      : `Last heard from ${timeInWords(now - position.lastHeardAt)} ago; it may be waiting for you`;
  const link = position.link === undefined ? undefined : chatLink(position.link, "open it");
  const wake = position.wake === undefined ? "" : `. ${wakeWords(position.wake, now)}`;
  return `• *${named(position.key)}*: ${mail}. ${session}${link === undefined ? "" : `: ${link}`}${wake}`;
}

// A provider's code is an id, letters, digits, `_` and `-`, so it carries no markup; it is set as code all the same.
function wakeWords(wake: ToldWake, now: number): string {
  const asked = `A wake was asked for ${timeInWords(now - wake.requestedAt)} ago`;
  switch (wake.kind) {
    case "waiting":
      return `${asked}, with no answer yet`;
    case "accepted":
      return `${asked}, and its provider took the request`;
    case "not_applicable":
      return `${asked}, and its method does not apply to it`;
    case "rejected":
      return `${asked}, and its provider refused it: \`${wake.code}\``;
    case "expired":
      return `${asked}, and had no answer`;
    default:
      return unreachable(wake);
  }
}

function limitLines(telling: SendLimitTelling): readonly string[] {
  const sender = named(telling.sender.key);
  const minute = telling.refusals.find((refusal) => refusal.limit === "sender_per_minute");
  const others = telling.refusals.filter((refusal) => refusal.limit !== "sender_per_minute");
  const listed = atMost(others.map((refusal) => `• ${refusalWords(refusal)}`));
  if (minute === undefined) {
    // What to do here is to raise the limit in the topology, which a topology
    // cannot yet do (#381's step 3): until it can, the line is left out.
    return [`⚠️ *${sender} reached a limit on sending*`, ...listed];
  }
  return [
    `🛑 *${sender} may be in a loop*`,
    `It made ${count(minute.bound)} deliveries in a minute, and more are being refused.`,
    ...listed,
    // The telling carries no link for the sender's session, so none is given.
    "→ If it goes on, stop its session.",
  ];
}

function refusalWords(refusal: ToldRefusal): string {
  const to = addresseeWords(refusal.to);
  const bound = count(refusal.bound);
  switch (refusal.limit) {
    case "mail_not_taken":
      return `${bound} of its messages to ${to} not yet taken`;
    case "pair_per_hour":
      return `${bound} messages to ${to} in an hour`;
    case "pair_per_day":
      // A person role's day counts only what the position sent; a position's counts both ways.
      return `${bound} messages ${refusal.to.kind === "person_role" ? "to" : "with"} ${to} in a day`;
    case "sender_per_minute":
      return `${bound} deliveries to positions in a minute`;
    case "sender_per_hour":
      return `${bound} deliveries to positions in an hour`;
    case "sender_per_day":
      return `${bound} deliveries to positions in a day`;
    default:
      return unreachable(refusal.limit);
  }
}

function addresseeWords(to: ToldAddressee): string {
  switch (to.kind) {
    case "position":
      return named(to.key);
    case "person_role":
      return `the ${escaped(to.role)}s`;
    case "positions":
      return "positions";
    default:
      return unreachable(to);
  }
}

function atMost(lines: readonly string[]): readonly string[] {
  const named = lines.slice(0, CHAT_LINES_NAMED);
  const rest = lines.length - named.length;
  return rest > 0 ? [...named, `and ${rest} more`] : named;
}

// Written out with a comma for each thousand, whatever the platform's locale.
function count(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+$)/g, ",");
}

/**
 * A position's key as the chat text writes it. A key cannot hold a mark of
 * chat text but `_`, which may follow a `-` (`payments/lead-_x_`) and there
 * open italics, on Slack as on a service that reads Markdown. Neither has a
 * way to escape `_`, but neither formats inside code, and a key cannot hold
 * a backtick, so a key that holds `_` is written as code.
 */
export function named(key: string): string {
  return key.includes("_") ? `\`${escaped(key)}\`` : escaped(key);
}

/**
 * A value as chat text holds it: `&`, `<` and `>` written as `&amp;`, `&lt;`
 * and `&gt;`, the three a chat service reads as a link, a mention or an
 * escape, so no value can make one.
 */
export function escaped(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * A link to `address` showing `words`, or absent where the address may not
 * be made a link: one holding `|`, which ends the address and begins the
 * words, or longer than {@link CHAT_LINK_MAX_LENGTH}. The address is a
 * session's link, whose own check passed, so it is visible ASCII beginning
 * `https://`; `&`, `<` and `>` in it are escaped, which a chat service reads
 * back as the characters themselves.
 */
export function chatLink(address: string, words: string): string | undefined {
  if (address.length > CHAT_LINK_MAX_LENGTH || address.includes("|")) return undefined;
  return `<${escaped(address)}|${escaped(words)}>`;
}

/**
 * A length of time in words, rounded down, as the CLI's `time-text` rounds
 * it, in minutes under two hours, hours under two days, and days after:
 * "under a minute", "35 min", "2 h", "3 days". Never negative: a contact
 * kept after the telling was read can seem to come after it.
 */
export function timeInWords(milliseconds: number): string {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}
