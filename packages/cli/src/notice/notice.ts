import type { ReceivedAnswer } from "@politburo/core";
import { visibleLine } from "@politburo/core";
import type { DrainDeadline } from "../client/client.ts";
import { reportInAgainAs } from "../refusal/refusal.ts";
import { age, when } from "../time-text/time-text.ts";

// One notice as a session is told of it: the listener prints a line for each
// notice as mail arrives, and enrol and join print one for each delivery
// report-in handed over, in the same form, so a session reads both the same way.

/** A notice of a delivery: a receive's and a report-in's are the same shape. */
export type Notice = ReceivedAnswer["notices"][number];

/** The original audience size, without naming any other recipient. */
export function alsoSent(count: number): string {
  return `also sent to ${count} ${count === 1 ? "other" : "others"}`;
}

/** A notice is no receipt. The server decides whether an ack is in time. */
export function receiptGuidance(collectBy: number): string {
  return `Ack receipt by ${when(collectBy)} before acting. If collection expires, do not act.`;
}

/** A notice as one line, `<delivery> <message> <cursor>`, every control in it shown, with no newline. */
export function noticeLine(notice: Notice): string {
  const others = notice.otherRecipients === undefined ? "" : ` ${alsoSent(notice.otherRecipients)}`;
  const by = notice.collectBy === undefined ? "" : ` ${receiptGuidance(notice.collectBy)}`;
  return visibleLine(`${notice.delivery} ${notice.message} ${notice.cursor}${others}${by}`);
}

/**
 * A return of a message this session's position sent: the delivery came back
 * and was not handed over to any session of its recipient's position. A
 * receive's and a report-in's are the same shape, and only a request that
 * reads returns is given them; a server before #259 gives none.
 */
export type Returned = NonNullable<ReceivedAnswer["returns"]>[number];

/**
 * A return as one line, `returned: <delivery> <message> <cursor>: …`, every
 * control in it shown, with no newline. It begins with a word, never a
 * delivery id's shape, so no reader takes it for a notice. It says only what is
 * true of every return, that the message came back, and leaves why to
 * fetch-return: a message sent to one session may come back after that
 * session acked receipt of it (#360), so the line no longer says that no
 * session had it. Either way it says nothing of the work the message asked for.
 */
export function returnedLine(returned: Returned): string {
  return visibleLine(
    `returned: ${returned.delivery} ${returned.message} ${returned.cursor}: this message came back; read why with the fetch-return command`,
  );
}

/** A notice or a return, in the order of their cursors, as one receive gives them. */
export type Mail =
  | { readonly kind: "notice"; readonly notice: Notice }
  | { readonly kind: "returned"; readonly returned: Returned };

/**
 * A receive's notices and returns as one list in cursor order, the order the
 * mailbox holds them in, so a reader keeps each cursor as it goes and never
 * keeps one past a line it has not printed. An answer with no returns, as a
 * server before #259 gives, is its notices.
 */
export function mailInOrder(notices: readonly Notice[], returns: readonly Returned[] = []): readonly Mail[] {
  const all: Mail[] = [
    ...notices.map((notice): Mail => ({ kind: "notice", notice })),
    ...returns.map((returned): Mail => ({ kind: "returned", returned })),
  ];
  return all.sort((a, b) => cursorOf(a) - cursorOf(b));
}

/** The cursor a reader keeps once it has printed this line. */
export function cursorOf(mail: Mail): number {
  return mail.kind === "notice" ? mail.notice.cursor : mail.returned.cursor;
}

/** The delivery a notice or a return is of. */
export function deliveryOf(mail: Mail): string {
  return mail.kind === "notice" ? mail.notice.delivery : mail.returned.delivery;
}

/**
 * The line the listener prints, once a run, when the server told the session
 * its position drains: an apply no longer holds it, so the session is to hand
 * over, as the standing instructions say. It begins with a word, never a
 * delivery id's shape, so no reader takes it for a notice. A drain with a
 * limit says by when, as the server's clock gives it, and how long is left
 * then, as the server counted it, so a session whose own clock is off is
 * told the right time left (#362).
 */
export function drainingLine(limit?: DrainDeadline): string {
  const by = limit === undefined ? "" : ` ${drainDeadlineText(limit)}`;
  return `draining: an apply no longer holds this position, so hand over${by}: tell whoever directs you, inform the positions \`positions\` lists for it, or the owners and admins with \`send --to-people\` (older servers: \`send --to-owners\`), of what is unfinished, ack receipt only of the mail you will deal with, then run \`hand-over\` and stop`;
}

/** A drain's limit in words: by its last instant, in the time the server said was left. */
export function drainDeadlineText(limit: DrainDeadline): string {
  return `by ${when(limit.endsBy)}, in ${age(limit.left)}`;
}

/**
 * The line a listener prints as it ends because a later listener of the same
 * session, running on this machine, took its place (25 Dec 2026, #348). The
 * kit says to arm the listener again whenever its monitor ends, so an end
 * without a word would have a session that reads two monitors arm a third
 * each time one gives way, for ever. It begins with a word, never a delivery
 * id's shape, and holds neither "replaced" nor "stop", which tell a session
 * to stop working as its position.
 */
export const TAKEN_OVER_LINE =
  "taken over: a later listener of this session runs on this machine and listens in its place, so do not arm this one again";

/**
 * The line the listener prints when the server told the session its role
 * charter changed and the listener has fetched and kept the new one. It
 * begins with a word, never a delivery id's shape, so no reader takes it
 * for a notice.
 */
export function charterChangedLine(version: number): string {
  return `charter changed: the charter at topology version ${version} is kept; read it with the charter command`;
}

/**
 * The line the listener prints when the server told the session its charter
 * changed and handed the new one over, but it could not be kept: the
 * `charter` command would print the older one, and the server will not tell
 * the session again, so it says to fetch it.
 */
export function charterNotKeptLine(version: number): string {
  return `charter changed: the charter at topology version ${version} was fetched but not kept, and mail waits until it is; fetch and read it with the fetch-charter command`;
}

/**
 * The line the listener prints when the server handed the new charter over
 * but the session's state could no longer be read, so it was not kept: no
 * command runs as the session without its state, `fetch-charter` among
 * them, so the line says to report in before fetching it (#250).
 */
export function charterUnreadLine(version: number, cli: string): string {
  return `charter changed: the charter at topology version ${version} was fetched but not kept, since this session's state can no longer be read, and mail waits until it reports in again; ${reportInAgainAs(cli)}, then read the charter with the charter command`;
}

/**
 * The line the listener prints when the server handed a charter over while
 * a later version of this session's was already kept, and the session's
 * state could no longer be read: the later one stands and the `charter`
 * command prints it, but with no state no command runs as the session, the
 * `charter` command among them, so mail waits until it reports in again, and
 * the line says to report in before reading it (#250).
 */
export function charterStandingLine(version: number, cli: string): string {
  return `charter changed: a later charter, at topology version ${version}, is already kept and stands, but this session's state can no longer be read, and mail waits until it reports in again; ${reportInAgainAs(cli)}, then read the charter with the charter command`;
}

/**
 * The line the listener prints, once an outage, when every call it made has
 * failed for `afterMs`, counted by its own measure: from then on it asks
 * every `everyMs` until the server answers. It points to the README's section
 * on what to check, since a host whose platform refuses every call at a limit
 * is answered as a fault no client can tell from any other (24 Dec 2026,
 * #222). It begins with a word, never a delivery id's shape, so no reader
 * takes it for a notice.
 */
export function serverFailingLine(outage: { readonly afterMs: number; readonly everyMs: number }): string {
  return `server failing: every call to the server has failed for ${outage.afterMs / 60_000} minutes, so the listener asks every ${outage.everyMs / 60_000} minutes until it answers; a host can fail every call for hours when its platform reaches a limit, and the person who runs it can check, as 'When every call fails' in Politburo's README says: https://github.com/politburo/politburo#when-every-call-fails`;
}

/**
 * The line the listener prints when the server answers again after it
 * printed {@link serverFailingLine}'s line, once an outage: it then asks as it did
 * before. It begins with a word, never a delivery id's shape.
 */
export const SERVER_ANSWERING_LINE = "server answering: the server answers again, so the listener asks as before";
