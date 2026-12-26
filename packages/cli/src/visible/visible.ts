// Text from another party, made safe to print. A terminal reads a control
// character, such as the escape that begins a sequence to move the cursor or
// clear the screen, as a command to itself, so a sender could otherwise
// rewrite what the reader sees. Some characters that are not controls do as
// much harm in another way (#130): U+2028 and U+2029 end a line in some
// readers; the bidi embeddings, overrides and isolates make a line read in
// another order than it is; and the tag characters cannot be seen by a person
// but are read by an agent. Each is shown as `\xHH`, `\uHHHH` or `\u{HHHHH}`
// instead. The bidi marks (U+200E, U+200F, U+061C) and the joiners (U+200C,
// U+200D) are left: ordinary text in several scripts, and most compound emoji,
// need them, and none reorders a line on its own. A few flag emoji are built
// from tag characters and print as escapes, which the owners accepted.

// What is escaped beside the controls: line and paragraph separators, bidi
// embeddings, overrides and isolates, and tag characters.
const NOT_CONTROLS = "\u2028\u2029\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}";

// Control characters (C0, DEL and C1) and the others above; and the same without a tab and a newline.
const ANY_ESCAPED = new RegExp(`[\\p{Cc}${NOT_CONTROLS}]`, "gu");
const ESCAPED_BUT_TAB_AND_NEWLINE = new RegExp(`[^\\P{Cc}\\t\\n]|[${NOT_CONTROLS}]`, "gu");

/** A line with every character above shown, so none can end it, reorder it or add a line that reads as one of ours. */
export function visibleLine(text: string): string {
  return escaped(text, ANY_ESCAPED);
}

/** A body with every character above shown but a tab and a newline, which it keeps. */
export function visibleBody(text: string): string {
  return escaped(text, ESCAPED_BUT_TAB_AND_NEWLINE);
}

function escaped(text: string, pattern: RegExp): string {
  return text.replace(pattern, (character) => {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x80) return `\\x${code.toString(16).padStart(2, "0")}`;
    if (code <= 0xffff) return `\\u${hex4(code)}`;
    return `\\u{${code.toString(16)}}`;
  });
}

function hex4(code: number): string {
  return code.toString(16).padStart(4, "0");
}

// What JSON.stringify leaves as it is of the characters above: DEL, C1 and the
// rest, since it escapes C0 alone.
const LEFT_BY_JSON = new RegExp(`[\\u007f-\\u009f${NOT_CONTROLS}]`, "gu");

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
