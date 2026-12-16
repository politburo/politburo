import { z } from "zod";

// A message may carry a reference: an opaque URI into whatever system records
// the work, such as an issue or a pull request. The control plane stores it
// and never reads what it points to. It sits in a folder of its own so the
// message and the delivery can both use it without importing each other.

/** The longest reference a message may carry, in characters. */
export const MESSAGE_REFERENCE_MAX_LENGTH = 2_048;

// The shape RFC 3986 gives a URI: a scheme and a colon, then a hierarchical
// part (an optional authority after "//", whose host may be an IP literal in
// brackets, then a path), an optional query after the first "?" and an
// optional fragment after the one "#", each using only the characters it
// allows there, every "%" starting an escape of two hex digits. ASCII only,
// so a lone surrogate, a space or a control character is never part of one.
// Brackets appear only around an IP literal; what is inside one is not
// checked further, and a port is read as the start of the path, whose
// characters it shares.
const ESCAPE = "%[0-9A-Fa-f]{2}";
const UNRESERVED_OR_SUB_DELIM = `[A-Za-z0-9\\-._~!$&'()*+,;=]|${ESCAPE}`;
const PCHAR = `${UNRESERVED_OR_SUB_DELIM}|[:@]`;
const AUTHORITY = `//(?:(?:${UNRESERVED_OR_SUB_DELIM}|:)*@)?(?:\\[[A-Za-z0-9\\-._~!$&'()*+,;=:]+\\]|(?:${UNRESERVED_OR_SUB_DELIM})*)`;
const URI = new RegExp(
  `^[A-Za-z][A-Za-z0-9+.\\-]*:(?:${AUTHORITY})?(?:${PCHAR}|/)*(?:\\?(?:${PCHAR}|[/?])*)?(?:#(?:${PCHAR}|[/?])*)?$`,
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
