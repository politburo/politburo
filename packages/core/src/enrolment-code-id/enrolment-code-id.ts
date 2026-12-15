import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";

// An enrolment code's id names the code's own stream and is the subject of
// its text. It sits in a folder of its own so the position, which records the
// code a session was bound with, can name it without importing the enrolment
// code, which already imports the position.

/** An enrolment code's id: the stream's id, and the part of the code's text before the dot. */
export type EnrolmentCodeId = Id<"EnrolmentCodeId">;
export const enrolmentCodeId: IdConstructor<"EnrolmentCodeId"> = idConstructor("EnrolmentCodeId");
