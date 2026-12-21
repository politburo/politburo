// Text from another party, made safe to print. A terminal reads a control
// character, such as the escape that begins a sequence to move the cursor or
// clear the screen, as a command to itself, so a sender could otherwise
// rewrite what the reader sees. Each control character is shown as `\xHH`
// or `\u00HH` instead.

// Control characters: C0, DEL and C1; and the same without a tab and a newline.
const ANY_CONTROL = /\p{Cc}/gu;
const CONTROL_BUT_TAB_AND_NEWLINE = /[^\P{Cc}\t\n]/gu;

/** A line with every control character shown, so none can end it or add a line that reads as one of ours. */
export function visibleLine(text: string): string {
  return escaped(text, ANY_CONTROL);
}

/** A body with every control character shown but a tab and a newline, which it keeps. */
export function visibleBody(text: string): string {
  return escaped(text, CONTROL_BUT_TAB_AND_NEWLINE);
}

function escaped(text: string, pattern: RegExp): string {
  return text.replace(pattern, (character) => {
    const code = character.charCodeAt(0);
    const hex = code.toString(16).padStart(2, "0");
    return code < 0x80 ? `\\x${hex}` : `\\u00${hex}`;
  });
}

// DEL and C1 controls, which JSON.stringify leaves as they are.
const LEFT_BY_JSON = /[\u007f-\u009f]/gu;

/**
 * A value as JSON with every control character escaped: `JSON.stringify`
 * escapes C0 but leaves DEL and C1, which a terminal may read as commands
 * (U+009B begins a sequence as the escape does). The escapes are JSON's own,
 * so the text parses to the same value.
 */
export function visibleJson(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(
    LEFT_BY_JSON,
    (character) => `\\u00${character.charCodeAt(0).toString(16)}`,
  );
}
