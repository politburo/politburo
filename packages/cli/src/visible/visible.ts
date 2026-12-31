// What the CLI says of text made visible. The rules themselves are the
// core's, shared with the web view (#630).
import { visibleLine } from "@politburo/core";

/**
 * The line a command that printed a body writes on standard error when it
 * escaped some of it (#425): a body is shown escaped wherever it goes, a
 * terminal, a pipe or a file, since an agent's output is a pipe and the person
 * watching it cannot see what it reads, so a script that needs the text as it
 * was sent is told the way to it. The command is named as its caller runs it,
 * `--as-person` included for a person, since without it the command acts as a
 * session.
 */
export function escapedBodyNote(command: string, count: number): string {
  const characters = count === 1 ? "1 character that does" : `${count} characters that do`;
  return `politburo: the body holds ${characters} not show as sent, printed as escapes; ${command} --json gives the text exactly.`;
}

/** How much of a value that matches nothing a line shows: under the 16 characters a search for a secret looks for. */
export const UNMATCHED_SHOWN = 8;

/**
 * A value given where an id goes that matches nothing this home keeps, as a
 * line may name it: its first characters and its length, never whole, since
 * a token of 64 hex digits has an id's shape and may be pasted in the wrong
 * place (#386). A value that matches a state kept is named as it is.
 */
export function unmatchedNamed(value: string): string {
  const characters = [...value];
  const shown = characters.slice(0, UNMATCHED_SHOWN).join("");
  const cut = characters.length > UNMATCHED_SHOWN ? "…" : "";
  return `${visibleLine(shown)}${cut}, ${characters.length} characters long`;
}
