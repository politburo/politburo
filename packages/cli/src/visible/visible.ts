// Text from another party, made safe to print. A terminal reads a control
// character, such as the escape that begins a sequence to move the cursor or
// clear the screen, as a command to itself, so a sender could otherwise
// rewrite what the reader sees. Some characters that are not controls do as
// much harm in another way (#130): U+2028 and U+2029 end a line in some
// readers, and every character Unicode calls ignorable by default
// (`\p{Default_Ignorable_Code_Point}`) is one a reader is not meant to see,
// among them the bidi embeddings, overrides and isolates, which make a line
// read in another order than it is, the tag characters, which a person cannot
// see and an agent can read, the zero-width space, the word joiner, the byte
// order mark, the soft hyphen, the variation selectors and the fillers. Each is
// shown as `\xHH`, `\uHHHH` or `\u{HHHHH}` instead. The owners named the
// property, which moves with Unicode, rather than a list. Left as they are, by
// name: the bidi marks (U+061C, U+200E, U+200F) and the joiners (U+200C,
// U+200D), which ordinary text in several scripts and most compound emoji need
// and none of which reorders a line on its own, and U+FE0E and U+FE0F, which
// choose a symbol's text or emoji form. A few flag emoji built from tag
// characters, and the rare ideographs and scripts that use the other variation
// selectors, print with escapes, which the owners accepted. This makes hiding
// text harder; a sender can still hide a message in a pattern of the
// characters left alone.

// The characters of the property left as they are, by name.
const LEFT_BY_NAME = "\\u061c\\u200c-\\u200f\\ufe0e\\ufe0f";

// What is escaped: the controls (C0, DEL and C1), the separators and the
// property, but for the characters left by name.
const ESCAPABLE = "\\p{Cc}\\u2028\\u2029\\p{Default_Ignorable_Code_Point}";

// Every character above; and the same without a tab and a newline.
const ANY_ESCAPED = new RegExp(`(?![${LEFT_BY_NAME}])[${ESCAPABLE}]`, "gu");
const ESCAPED_BUT_TAB_AND_NEWLINE = new RegExp(`(?![\\t\\n${LEFT_BY_NAME}])[${ESCAPABLE}]`, "gu");

/** A line with every character above shown, so none can end it, reorder it or add a line that reads as one of ours. */
export function visibleLine(text: string): string {
  return escaped(text, ANY_ESCAPED);
}

/** A body with every character above shown but a tab and a newline, which it keeps. */
export function visibleBody(text: string): string {
  return escaped(text, ESCAPED_BUT_TAB_AND_NEWLINE);
}

/** A body as `visibleBody` shows it, with how many of its characters it escaped. */
export function visibleBodyCounted(text: string): { readonly text: string; readonly escaped: number } {
  let count = 0;
  const shown = escaped(text, ESCAPED_BUT_TAB_AND_NEWLINE, () => {
    count += 1;
  });
  return { text: shown, escaped: count };
}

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

function escaped(text: string, pattern: RegExp, counted: () => void = () => {}): string {
  return text.replace(pattern, (character) => {
    counted();
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x80) return `\\x${code.toString(16).padStart(2, "0")}`;
    if (code <= 0xffff) return `\\u${hex4(code)}`;
    return `\\u{${code.toString(16)}}`;
  });
}

function hex4(code: number): string {
  return code.toString(16).padStart(4, "0");
}

// What JSON.stringify leaves as it is of the characters above: all but C0,
// which it escapes in a string itself, and whose only use outside one is the
// newlines of an indented value.
const LEFT_BY_JSON = new RegExp(`(?![\\u0000-\\u001f${LEFT_BY_NAME}])[${ESCAPABLE}]`, "gu");

/**
 * A value as JSON with every character `visibleLine` shows escaped:
 * `JSON.stringify` escapes C0 but leaves DEL and C1, which a terminal may read
 * as commands (U+009B begins a sequence as the escape does), and the others
 * above. The escapes are JSON's own, a tag character's as its two UTF-16
 * halves, so the text parses to the same value.
 */
export function visibleJson(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(LEFT_BY_JSON, (character) =>
    Array.from({ length: character.length }, (_, index) => `\\u${hex4(character.charCodeAt(index))}`).join(""),
  );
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
