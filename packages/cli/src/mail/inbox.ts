import { type ReceivedAnswer, receivedAnswer, unreachable } from "@politburo/core";
import { parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { keepCursor } from "../state/state.ts";
import { openSession, SESSION_OPTIONS } from "./session.ts";

// `politburo inbox`: lists the notices in the session's mailbox after its
// saved cursor, without waiting. It reads; `listen` owns the cursor, so the
// cursor is kept only when asked, with `--advance`.

const OPTIONS = { ...SESSION_OPTIONS, advance: { type: "boolean" }, all: { type: "boolean" } } as const;

/**
 * The most receives one inbox makes: ten pages of at most 100 notices. It
 * stops sooner at a page that is empty; at the bound it says more may wait.
 */
export const INBOX_RECEIVES_MAX = 10;

type Notice = ReceivedAnswer["notices"][number];

export async function inbox(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  // Reading from the start and keeping where it ended could move the cursor `listen` relies on.
  if (values.all === true && values.advance === true) {
    return failUsage(io, {
      json,
      message: "--all reads from the start and keeps no cursor: give it without --advance.",
    });
  }
  const session = await openSession(io, values);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { server, state, credential, home } = session.value;

  const notices: Notice[] = [];
  let next = values.all === true ? 0 : state.cursor;
  let more = false;
  for (let receives = 1; ; receives += 1) {
    const result = await callRetrying(
      {
        server,
        operation: "receive",
        body: { topology: state.topology, after: next },
        credential,
        answer: receivedAnswer,
      },
      io.sleep,
    );
    // What was received before a failure is not printed: the cursor did not move, and inbox again shows it.
    if (result.kind !== "ok") return failCall(io, { json, failure: result });
    notices.push(...result.value.notices);
    next = result.value.next;
    if (result.value.notices.length === 0) break;
    if (receives === INBOX_RECEIVES_MAX) {
      more = true;
      break;
    }
  }

  io.stdout(
    json
      ? `${JSON.stringify({ notices, next, more })}\n`
      : notices.map((notice) => `${notice.delivery} ${notice.message} ${notice.cursor}\n`).join(""),
  );
  if (more && !json) {
    // `--all` reads from 0 whatever the saved cursor, so neither reading on nor keeping the cursor follows from it.
    const then =
      values.all === true
        ? "Run inbox without --all to read from the saved cursor."
        : values.advance === true
          ? "Run inbox again to read on."
          : "Run inbox --advance to keep the cursor past them, then run it again.";
    io.stderr(
      `politburo: more mail may wait after cursor ${next}: inbox stops after ${INBOX_RECEIVES_MAX} pages. ${then}\n`,
    );
  }
  if (values.advance !== true) return EXIT.ok;
  const kept = await keepCursor({ home, state, cursor: next });
  switch (kept.kind) {
    case "kept":
      return EXIT.ok;
    case "replaced":
      return failCall(io, { json, failure: { kind: "stop", code: "session_replaced" } });
    case "not_kept":
      io.stderr(
        json
          ? `${JSON.stringify({ error: { code: "state_not_kept", reason: kept.reason } })}\n`
          : `politburo: the notices were listed, but the cursor could not be kept (${kept.reason}). Run inbox --advance again, or enrol again.\n`,
      );
      return EXIT.fault;
    default:
      return unreachable(kept);
  }
}
