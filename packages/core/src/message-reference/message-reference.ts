import { z } from "zod";

// A message may carry a reference: an opaque URI into whatever system records
// the work, such as an issue or a pull request. The control plane stores it
// and never reads what it points to. It sits in a folder of its own so the
// message and the delivery can both use it without importing each other.

/** The longest reference a message may carry, in characters. */
export const MESSAGE_REFERENCE_MAX_LENGTH = 2_048;

// RFC 3986: a scheme, a colon, then only characters a URI may hold, each "%"
// starting an escape of two hex digits. ASCII only, so a lone surrogate, a
// space or a control character is never part of one.
const URI = /^[A-Za-z][A-Za-z0-9+.-]*:(?:[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/;

/**
 * Whether a text can be a message's reference: a URI as RFC 3986 writes one,
 * of at most {@link MESSAGE_REFERENCE_MAX_LENGTH} characters. Nothing is
 * resolved or normalised: the text is kept as it is given.
 */
export function isMessageReference(text: string): boolean {
  return text.length <= MESSAGE_REFERENCE_MAX_LENGTH && URI.test(text);
}

/** A reference as an event records it. */
export const storedMessageReference: z.ZodType<string> = z.string().refine(isMessageReference, "not a reference");
