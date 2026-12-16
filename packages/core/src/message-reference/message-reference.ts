import { z } from "zod";

// A message may carry a reference: an opaque URI into whatever system records
// the work, such as an issue or a pull request. The control plane stores it
// and never reads what it points to. It sits in a folder of its own so the
// message and the delivery can both use it without importing each other.

/** The longest reference a message may carry, in characters. */
export const MESSAGE_REFERENCE_MAX_LENGTH = 2_048;

// The shape RFC 3986 gives a URI: a scheme and a colon, then a hierarchical
// part, an optional query after the first "?" and an optional fragment after
// the one "#", each using only the characters it allows there, every "%"
// starting an escape of two hex digits. ASCII only, so a lone surrogate, a
// space or a control character is never part of one. The hierarchical part
// is an authority after "//" (an optional user, a host that may be an IP
// literal in brackets, an optional port of digits) and a path that is empty
// or starts with "/", or else a path alone. What an IP literal holds is not
// checked further. Each part ends at a character the next does not take, so
// a text is refused in time that grows with its length, not its square: a
// stored reference is checked on every load of its stream.
const ESCAPE = "%[0-9A-Fa-f]{2}";
const UNRESERVED_OR_SUB_DELIM = `[A-Za-z0-9\\-._~!$&'()*+,;=]|${ESCAPE}`;
const PCHAR = `${UNRESERVED_OR_SUB_DELIM}|[:@]`;
const USER = `(?:(?:${UNRESERVED_OR_SUB_DELIM}|:)*@)?`;
const HOST = `(?:\\[(?:[A-Za-z0-9\\-._~!$&'()*+,;=:]|${ESCAPE})+\\]|(?:${UNRESERVED_OR_SUB_DELIM})*)`;
const WITH_AUTHORITY = `//${USER}${HOST}(?::[0-9]*)?(?:/(?:${PCHAR})*)*`;
const PATH_ALONE = `(?:/?(?:${PCHAR})+(?:/(?:${PCHAR})*)*|/)?`;
const URI = new RegExp(
  `^[A-Za-z][A-Za-z0-9+.\\-]*:(?:${WITH_AUTHORITY}|${PATH_ALONE})(?:\\?(?:${PCHAR}|[/?])*)?(?:#(?:${PCHAR}|[/?])*)?$`,
);

/**
 * Whether a text can be a message's reference: a URI in the shape RFC 3986
 * gives one, of at most {@link MESSAGE_REFERENCE_MAX_LENGTH} characters.
 * Nothing is resolved or normalised: the text is kept as it is given.
 */
export function isMessageReference(text: string): boolean {
  return text.length <= MESSAGE_REFERENCE_MAX_LENGTH && URI.test(text);
}

/** A reference as an event records it. */
export const storedMessageReference: z.ZodType<string> = z.string().refine(isMessageReference, "not a reference");
