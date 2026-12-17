import { z } from "zod";
import { type MessageId, messageId } from "../message-id/message-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { type Instant, instant } from "../time/time.ts";

// A message's body, kept outside the log in a table of its own, keyed by the
// message's id, so that it can be kept for less time than the log and
// deleted. The log records its size in bytes and nothing of its text. A send
// writes it in the transaction that stores the message, through its handler's
// `storeContent`, so a refused or failed send leaves no body and a retry
// writes no second one.

/** The largest body a message may carry: 64 KiB of UTF-8. */
export const MESSAGE_BODY_MAX_BYTES = 65_536;

/** Why a text cannot be a message's body. */
export type MessageBodyError =
  /**
   * It is empty: no bytes at all. A message with nothing in it tells its
   * recipient nothing, and hosts differ on whether they can store an empty
   * BLOB. A body of whitespace alone is a body.
   */
  | { readonly code: "message_body_empty" }
  /** Its UTF-8 is longer than {@link MESSAGE_BODY_MAX_BYTES}. */
  | { readonly code: "message_body_too_large" }
  /** It is not well-formed UTF-16: a lone surrogate has no UTF-8, and storage would keep it as U+FFFD. */
  | { readonly code: "message_body_invalid" };

/** The size in bytes of a text that can be a message's body, or why it cannot be one. */
export function measureBody(body: string): Result<number, MessageBodyError> {
  if (!body.isWellFormed()) return err({ code: "message_body_invalid" });
  const bytes = new TextEncoder().encode(body).byteLength;
  if (bytes === 0) return err({ code: "message_body_empty" });
  return bytes > MESSAGE_BODY_MAX_BYTES ? err({ code: "message_body_too_large" }) : ok(bytes);
}

const bodyRow = z.object({
  message_id: z.string().transform((input, context) => {
    const made = messageId(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  }),
  // Its UTF-8, as a BLOB, so no binding that reads TEXT as a C string can cut
  // it short at an embedded NUL. Decoded strictly: bytes that are not UTF-8
  // are corruption. An empty body is read, though no send stores one now: a
  // host that could store one did so for sends made before they were
  // refused, and a fact stored is never retracted.
  body: z.instanceof(Uint8Array).transform((bytes, context) => {
    const decoded = decodeBody(bytes);
    if (decoded !== undefined && bytes.byteLength <= MESSAGE_BODY_MAX_BYTES) return decoded;
    context.issues.push({ code: "custom", input: bytes, message: "not a message's body" });
    return z.NEVER;
  }),
  recorded_at: z.int().refine((at) => instant(at).ok, "not an instant"),
});

/**
 * Stores the body of `message`, in the caller's transaction. The row goes
 * through the parser {@link readMessageBody} uses before it is written, so a
 * body is never stored that could not be read. Throws, writing nothing, on a
 * body that is not one (see {@link measureBody}), which the send's decision
 * has already refused, so an empty body never reaches a host's binding, and
 * when the message has a body already: the table's key refuses it, and the
 * transaction rolls back.
 */
export async function storeMessageBody(
  tx: StorageTransaction,
  stored: { readonly message: MessageId; readonly body: string; readonly recordedAt: Instant },
): Promise<void> {
  const measured = measureBody(stored.body);
  if (!measured.ok) throw new Error(`The body of message ${stored.message} is not one: ${measured.error.code}`);
  const row = {
    message_id: stored.message,
    body: new TextEncoder().encode(stored.body),
    recorded_at: stored.recordedAt,
  };
  const readable = bodyRow.safeParse(row);
  // A lone surrogate encodes as U+FFFD, so a body that reads back different is not one.
  if (!readable.success || readable.data.body !== stored.body) {
    throw new Error(
      `The body of message ${stored.message} could not be read back${readable.success ? " unchanged" : `:\n${z.prettifyError(readable.error)}`}`,
    );
  }
  await tx.exec("INSERT INTO message_bodies (message_id, body, recorded_at) VALUES (?, ?, ?)", [
    row.message_id,
    row.body,
    row.recorded_at,
  ]);
}

/** The body of `message`, or nothing when none is stored. Throws on a row that does not parse: only {@link storeMessageBody} writes the table. */
export async function readMessageBody(tx: StorageTransaction, message: MessageId): Promise<string | undefined> {
  const [row] = await tx.query("SELECT message_id, body, recorded_at FROM message_bodies WHERE message_id = ?", [
    message,
  ]);
  if (row === undefined) return undefined;
  const parsed = bodyRow.safeParse(row);
  if (!parsed.success) {
    throw new Error(`The body of message ${message} does not parse:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data.body;
}

/** The text of a body's UTF-8, or nothing for bytes that are not UTF-8. */
function decodeBody(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    // A fatal decoder throws a TypeError for bytes that are not UTF-8; anything else is a bug.
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}
