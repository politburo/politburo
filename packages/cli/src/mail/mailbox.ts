import { ok, type Result, type TopologyName } from "@politburo/core";
import type { Credential } from "../client/client.ts";
import { ENV, type Server, type UsageError, usage } from "../configuration/configuration.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { type CallFailure, failCall, type Rerun } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { openOwner, topologyFrom } from "../person/owner.ts";
import type { Caller } from "../refusal/refusal.ts";
import { keepStopTold } from "../state/kept-heartbeat.ts";
import { openSession, type Session } from "./session.ts";

// Whose mailbox `send`, `inbox`, `read`, `ack` and `fetch-return` act on: an enrolled
// session's, with its token and the topology it enrolled in, or, with
// `--as-person`, a person's, with the owner token and the topology named.
// Acting as a person is asked for and never inferred: an owner token in the
// environment alone changes nothing, so a session's shell that happens to
// hold one still acts as the session.

/**
 * The options of a mail command: the server's and the session's, as
 * `SESSION_OPTIONS` has them, then `--as-person` and the topology a person
 * acts in (written out, since a spread cannot be typed under
 * `isolatedDeclarations`).
 */
export const MAIL_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  position: { type: "string" },
  "as-person": { type: "boolean" },
  topology: { type: "string" },
} as const;

/** The mailbox a command acts on: who acts, the server, the credential its calls carry and the topology they name. */
export type Mailbox = {
  readonly server: Server;
  readonly credential: Credential;
  readonly topology: TopologyName;
} & ({ readonly caller: "session"; readonly session: Session } | { readonly caller: "person" });

/** What a mail command was given that says who acts. */
export type Acting = {
  readonly url?: string | undefined;
  readonly workspace?: string | undefined;
  readonly position?: string | undefined;
  readonly "as-person"?: boolean | undefined;
  readonly topology?: string | undefined;
};

/** Who the options given say acts, so a command can check what depends on it before anything is read. */
export function callerOf(given: Acting): Caller {
  return given["as-person"] === true ? "person" : "session";
}

/**
 * Whether a person's owner token is to come from standard input, which a
 * send's body then cannot: the two would run together. A terminal never
 * gives the token, which `openOwner` refuses to wait for there.
 */
export function ownerTokenOnStdin(io: PrintingIo, given: Acting): boolean {
  const set = io.env[ENV.ownerToken];
  return callerOf(given) === "person" && (set === undefined || set === "") && !io.stdinIsTerminal;
}

/**
 * Opens the mailbox a command acts on. As a session, through `openSession`;
 * `--topology` is a usage error there, since a session acts in the topology
 * it enrolled in. As a person, the topology from `--topology` or
 * `POLITBURO_TOPOLOGY`, then the owner token through `openOwner`;
 * `--position` is a usage error there, since a person holds no position.
 * Both are found before the token is read.
 */
export async function openMailbox(io: PrintingIo, given: Acting): Promise<Result<Mailbox, UsageError>> {
  if (callerOf(given) === "session") {
    if (given.topology !== undefined) {
      return usage("--topology is for --as-person: a session acts in the topology it enrolled in.");
    }
    const session = await openSession(io, given);
    if (!session.ok) return session;
    const { server, credential, state } = session.value;
    return ok({ caller: "session", server, credential, topology: state.topology, session: session.value });
  }
  if (given.position !== undefined) {
    return usage("--position names an enrolled session's position: --as-person acts as a person, who holds none.");
  }
  const topology = topologyFrom(io, given.topology);
  if (!topology.ok) return topology;
  const owner = await openOwner(io, given);
  if (!owner.ok) return owner;
  return ok({
    caller: "person",
    server: owner.value.server,
    credential: owner.value.credential,
    topology: topology.value,
  });
}

/**
 * Ends a mail command's failed call as `failCall` does, for the mailbox's
 * caller. A stop a session is told is kept beside its state first, as a
 * heartbeat keeps one, so the hooks know the position is no longer its own
 * whichever command learned it.
 */
export async function failMailCall(
  io: PrintingIo,
  mailbox: Mailbox,
  given: {
    readonly json: boolean;
    readonly failure: CallFailure;
    readonly rerun?: Rerun;
    /** The command's own words for a code its route means otherwise, as `failCall` takes them. */
    readonly sentences?: Readonly<Record<string, string>>;
    /** Set when the call followed output already printed, as `failCall` takes it. */
    readonly printed?: true;
  },
): Promise<ExitCode> {
  const { json, failure } = given;
  if (mailbox.caller === "session" && failure.kind === "stop") {
    const { home, state } = mailbox.session;
    await keepStopTold(io, { home, session: state, code: failure.code, json });
  }
  return failCall(io, { ...given, caller: mailbox.caller });
}
