import { describe, expect, it } from "vitest";
import { isPersonId, PERSON_ID_MAX_LENGTH } from "./identity.ts";

// What a host may give as a person's id, and what it may not.

describe("a person's id", () => {
  it(`is any well-formed text of 1 to ${PERSON_ID_MAX_LENGTH} code units, whether or not it fits the id syntax`, () => {
    expect(["a", "bea@example.org", "a b/c", "a".repeat(PERSON_ID_MAX_LENGTH)].map(isPersonId)).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it("is never empty, one code unit too long, or text with a lone surrogate", () => {
    expect(["", "a".repeat(PERSON_ID_MAX_LENGTH + 1), "bea\uD800", "\uDC00bea"].map(isPersonId)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});
