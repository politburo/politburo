// A word a POSIX shell reads back as the same text, for a command a hook
// prints for the agent to run: a path with a space or a quote in it would
// otherwise split into several words or end the command early.

const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** The text as one shell word: as it is when it holds only characters a shell leaves alone, else in single quotes. */
export function shellWord(text: string): string {
  if (PLAIN.test(text)) return text;
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}
