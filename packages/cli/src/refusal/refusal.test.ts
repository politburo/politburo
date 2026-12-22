import { describe, expect, it } from "vitest";
import { PERSON_SENTENCES, REFUSAL_SENTENCES, REPORT_IN_AGAIN } from "./refusal.ts";

const AGAIN =
  "run politburo join again with the invite this session joined with, or politburo enrol again with the code it enrolled with, whichever way it reported in";

describe("the advice to report in again", () => {
  it("names the join with its invite and the enrol with its code, since a refusal cannot tell which the session ran", () => {
    expect(REPORT_IN_AGAIN).toBe(AGAIN);
    expect({
      caller_unidentified: REFUSAL_SENTENCES.caller_unidentified,
      session_token_invalid: REFUSAL_SENTENCES.session_token_invalid,
      message_sender_unknown: REFUSAL_SENTENCES.message_sender_unknown,
      mailbox_unknown: REFUSAL_SENTENCES.mailbox_unknown,
      position_list_session_unknown: REFUSAL_SENTENCES.position_list_session_unknown,
    }).toEqual({
      caller_unidentified: `The server did not know who is calling: to get a session token, this session must ${AGAIN}; a person checks the owner token given in POLITBURO_OWNER_TOKEN or on standard input.`,
      session_token_invalid: `The server did not take the session token: check POLITBURO_URL and the workspace are the ones the session reported in at, or ${AGAIN}.`,
      message_sender_unknown: `The server does not know this session's position in its topology: ${AGAIN}, or ask an owner of the topology.`,
      mailbox_unknown: `The server does not know this session's mailbox in its topology: ${AGAIN}, or ask an owner of the topology.`,
      position_list_session_unknown: `The server does not know this session's position in the topology its state names: ${AGAIN}, or ask an owner of the topology.`,
    });
  });

  it("is the only way a sentence tells a session to enrol again, so none leaves out a session that joined", () => {
    const sentences = [...Object.values(REFUSAL_SENTENCES), ...Object.values(PERSON_SENTENCES)];
    const left = sentences.map((sentence) => sentence.replaceAll(REPORT_IN_AGAIN, ""));

    expect(sentences.filter((sentence) => sentence.includes(REPORT_IN_AGAIN))).toHaveLength(5);
    expect(left.filter((sentence) => /\benrol(s|ling)? again\b/.test(sentence))).toEqual([]);
  });
});
