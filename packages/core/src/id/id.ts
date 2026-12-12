import type { Brand } from "../brand/brand.ts";
import { err, ok, type Result } from "../result/result.ts";

/** An id of one kind. An id of another kind is not assignable to it. */
export type Id<Kind extends string> = Brand<string, Kind>;

export type IdError = {
  readonly code: "id_empty" | "id_too_long" | "id_malformed";
  /** The kind of id that was asked for, so a message can name it. */
  readonly kind: string;
};

/** Parses a string into an id of one kind. The only way to make one. */
export type IdConstructor<Kind extends string> = (input: string) => Result<Id<Kind>, IdError>;

/** The longest id accepted, in characters. A UUID is 36. */
export const ID_MAX_LENGTH = 64;

// ASCII letters, digits, "_" and "-", starting with a letter or a digit. This
// admits UUIDs, ULIDs and prefixed ids, and is safe unquoted in a URL path, a
// file name and a log line. Case is kept and compared exactly.
const ID_SYNTAX = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Makes the constructor for ids of one kind. Each model declares its own:
 *
 *     export type PositionId = Id<"PositionId">;
 *     export const positionId: IdConstructor<"PositionId"> = idConstructor("PositionId");
 *
 * An id is 1 to {@link ID_MAX_LENGTH} characters from ASCII letters, digits,
 * "_" and "-", and starts with a letter or a digit. Nothing is trimmed or
 * changed in case: an input that is not already an id is refused.
 */
export function idConstructor<Kind extends string>(kind: Kind): IdConstructor<Kind> {
  return (input) => {
    if (input.length === 0) return err({ code: "id_empty", kind });
    if (input.length > ID_MAX_LENGTH) return err({ code: "id_too_long", kind });
    if (!ID_SYNTAX.test(input)) return err({ code: "id_malformed", kind });
    return ok(input as Id<Kind>);
  };
}
