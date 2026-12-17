import type { BoundaryRefusal, OperationName, Operations } from "@politburo/core";

// What a person or an agent is told after a refusal: one plain sentence per
// code, saying what to do. The table is typed over every code the routes a
// session's commands call can give, as the core's table of operations
// declares them, so a code the core adds to one of those routes and this
// table lacks fails to compile. A code the table has no sentence for, such as
// one from a newer server, is printed alone.

/** The routes a session's commands call. A person's commands add theirs when they come. */
type SessionOperation =
  | "report_in"
  | "send"
  | "receive"
  | "fetch"
  | "ack_receipt"
  | "ack_processing"
  | "issue_mailbox_token";

/** Every refusal one of the named routes can give, its caller rule's and the route's own included. */
type RefusalOf<Name extends OperationName> = {
  readonly [Each in Name]: Awaited<ReturnType<Operations[Each]["serve"]>> extends infer R
    ? R extends { readonly ok: false; readonly error: infer E }
      ? E
      : never
    : never;
}[Name];

/** Every code a session's commands can be answered with, the boundary's own before any route included. */
export type SessionRefusalCode = RefusalOf<SessionOperation>["code"] | BoundaryRefusal["code"];

/** One sentence for each code, without its code, ending with a full stop. */
export const REFUSAL_SENTENCES: Readonly<Record<SessionRefusalCode, string>> = {
  route_unknown:
    "The server has no such route: check that POLITBURO_URL is the server's base URL, without /w/<workspace>, and that the server runs a version of Politburo with this command.",
  method_not_allowed: "The server refused the call's method, which this CLI does not choose: report it as a bug.",
  request_content_type_unsupported:
    "The server refused the call's content type, which this CLI does not choose: report it as a bug.",
  request_body_too_large: "The call is larger than the server takes: send a shorter body.",
  request_body_too_deep: "The call nests deeper than the server takes, which this CLI does not do: report it as a bug.",
  request_body_not_json: "The server did not read the call as JSON, which this CLI always sends: report it as a bug.",
  request_invalid:
    "The server did not take a value in the call, at the path shown: check the ids and options given, or update the CLI to the server's version.",
  caller_unidentified: "The server did not know who is calling: enrol again to get a session token.",
  caller_not_allowed: "This route is not for a session: a person's commands call it.",
  session_token_invalid:
    "The server did not take the session token: check POLITBURO_URL and the workspace are the ones the session enrolled at, or enrol again.",
  session_replaced: "A later session has reported in for this position, so this one must stop working as it.",
  mailbox_token_invalid: "The mailbox token has expired or does not check: get a new one with the session token.",
  enrolment_code_invalid: "The code is not one this workspace issued: check the server, the workspace and the code.",
  enrolment_code_used: "A code is used once: ask an owner of the topology for a new one.",
  enrolment_code_expired: "The code has expired: ask an owner of the topology for a new one.",
  message_sender_unknown:
    "The server does not know this session's position in its topology: enrol again, or ask an owner of the topology.",
  message_sender_not_current:
    "A later session has reported in for this position, so this one must stop working as it; the message was not sent.",
  message_sender_earlier_session:
    "An earlier session of this position used the same command id, and the message was not sent: run the command again, which sends it under a new id.",
  message_recipient_unknown:
    "No position or person with that name is in this topology: check the position id, or that the topology has an owner.",
  send_not_authorised:
    "The topology does not let this position send that kind of message to that recipient: check its charter, which enrol printed.",
  message_body_too_large:
    "The body is longer than 64 KiB of UTF-8: send a shorter one, or put the rest where a reference can point.",
  message_body_invalid: "The body is not well-formed text: send text that is UTF-8 throughout.",
  message_reference_invalid:
    "The reference is not a URI the server takes: give an ASCII URI with a scheme, such as https://example.org/pulls/7, of at most 2,048 characters.",
  mailbox_unknown:
    "The server does not know this session's mailbox in its topology: enrol again, or ask an owner of the topology.",
  mailbox_session_not_current:
    "A later session has reported in for this position, so this one must stop working as it.",
  receive_cursor_invalid: "The cursor is not one the server takes: run inbox with --all to read from the start.",
  delivery_unknown:
    "No delivery with that id is in this session's mailbox: check the id, which inbox prints first on each line.",
  delivery_not_handed_over:
    "The delivery has not been handed over yet: read it, or list it with inbox, before acking receipt.",
  delivery_receipt_already_acked:
    "This session has already acked receipt of the delivery: nothing more is needed for receipt.",
  delivery_receipt_not_acked:
    "This session has not acked receipt of the delivery: run politburo ack with the delivery id first, then ack processing.",
  delivery_processing_already_acked:
    "Processing of the delivery has already been acked, which ends it: nothing more is needed.",
};

/** The sentence for a code, or `undefined` for a code the table does not have. */
export function refusalSentence(code: string): string | undefined {
  const sentences: Readonly<Record<string, string>> = REFUSAL_SENTENCES;
  // Own keys only: a code such as `constructor` has no sentence.
  return Object.hasOwn(sentences, code) ? sentences[code] : undefined;
}
