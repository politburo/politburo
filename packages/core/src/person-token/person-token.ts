/**
 * What a person token begins with, before a full stop, so it says what it is,
 * as an invite does (#420). An invite begins `pb` and a number, so the two
 * never read as one. The host makes and checks the tokens; the CLI reads the
 * prefix to send a person token as `Authorization: Person <token>`, and any
 * other as `Owner <token>`, which is why it is kept here, where both see it.
 */
export const PERSON_TOKEN_PREFIX = "pbp1";
