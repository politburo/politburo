import type { ReceivedAnswer } from "@politburo/core";
import { visibleLine } from "../visible/visible.ts";

// One notice as a session is told of it: the listener prints a line for each
// notice as mail arrives, and enrol and join print one for each delivery
// report-in handed over, in the same form, so a session reads both the same way.

/** A notice of a delivery: a receive's and a report-in's are the same shape. */
export type Notice = ReceivedAnswer["notices"][number];

/** A notice as one line, `<delivery> <message> <cursor>`, every control in it shown, with no newline. */
export function noticeLine(notice: Notice): string {
  return visibleLine(`${notice.delivery} ${notice.message} ${notice.cursor}`);
}

/**
 * The line the listener prints when the server told the session its role
 * charter changed and the listener has fetched and kept the new one. It
 * begins with a word, never a delivery id's shape, so no reader takes it
 * for a notice.
 */
export function charterChangedLine(version: number): string {
  return `charter changed: the charter at topology version ${version} is kept; read it with the charter command`;
}
