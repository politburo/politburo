import { Secret } from "@politburo/core";
import { ENV } from "../configuration/configuration.ts";
import type { OwnSentences } from "../refusal/refusal.ts";

// What `join --standing` reads from its environment and sends in its
// report-in (designed 28 Dec 2026, #483; built for #491). A standing invite
// is one opaque text in a variable of its own. The CLI reads it into a
// `Secret` at once and never parses, measures, hashes, compares, prints or
// keeps it: an environment whose proxy fills a placeholder gives a program
// only the placeholder, which must go out unchanged, so the CLI refuses only
// a variable unset or empty and sends anything else as it is, in
// report-in's credential field and nowhere else, never in an address. The
// server, the workspace and the topology come from the variables that name
// them today, since the secret carries nothing the CLI can read.

/** The variable a standing invite's text is given in. */
export const STANDING_INVITE: "POLITBURO_STANDING_INVITE" = "POLITBURO_STANDING_INVITE";

/**
 * The variables a harness gives its own id for the conversation in, in the
 * order they are read: the harnesses' own first, so a value set by hand never
 * hides one, and our own last, for a harness or a person that sets it for each
 * conversation. The id is not a secret, and only orders the seats a join may
 * take; one set in an environment's settings is shared by every session there,
 * which the session kit's page says never to do.
 */
export const HARNESS_ID_VARIABLES = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "POLITBURO_HARNESS_ID"] as const;

/** One of {@link HARNESS_ID_VARIABLES}. */
export type HarnessIdVariable = (typeof HARNESS_ID_VARIABLES)[number];

/** The harness's id for this conversation, and the variable it came from, which the server compares it with alone. */
export type Harness = { readonly variable: HarnessIdVariable; readonly id: string };

type Env = Readonly<Record<string, string | undefined>>;

/** The standing invite the environment gives, or nothing when the variable is unset or empty. */
export function standingInviteFrom(env: Env): Secret<string> | undefined {
  const text = env[STANDING_INVITE];
  // The one look at the text: whether there is any. Nothing else of it is read.
  if (text === undefined || text === "") return undefined;
  return new Secret(text);
}

/**
 * The harness's id, from the first of {@link HARNESS_ID_VARIABLES} that is
 * set and not empty, or nothing. It is not checked here: `join --standing`
 * refuses an id that fails the core's `isHarnessId`, naming its variable,
 * before any call, since the server would refuse it on every run.
 */
export function harnessFrom(env: Env): Harness | undefined {
  for (const variable of HARNESS_ID_VARIABLES) {
    const id = env[variable];
    if (id !== undefined && id !== "") return { variable, id };
  }
  return undefined;
}

/** The settings a standing join needs beside the invite, each named by the variable it is read from. */
export const STANDING_SETTINGS: readonly string[] = [ENV.url, ENV.workspace, ENV.topology];

/** The settings of {@link STANDING_SETTINGS} the environment leaves unset or empty. */
export function missingSettings(env: Env): readonly string[] {
  return STANDING_SETTINGS.filter((name) => (env[name] ?? "") === "");
}

/** The session this home keeps for the topology under the join's own harness id, which the server finds its own by. */
export type OwnSession = { readonly position: string; readonly generation: number };

/**
 * The body of a standing report-in: its command id, the invite in the
 * credential field, `code`, where a code travels, the harness's id when there
 * is one, and the session kept under that id, when there is one. The invite is
 * revealed here and nowhere else, into the JSON body the client sends.
 */
export function standingReportInBody(given: {
  readonly commandId: string;
  readonly invite: Secret<string>;
  readonly harness: Harness | undefined;
  readonly own: OwnSession | undefined;
}): Readonly<Record<string, unknown>> {
  return {
    commandId: given.commandId,
    code: given.invite.reveal(),
    ...(given.harness === undefined ? {} : { harness: { variable: given.harness.variable, id: given.harness.id } }),
    ...(given.own === undefined ? {} : { session: { position: given.own.position, generation: given.own.generation } }),
  };
}

/** The refusal that is no failure: the session this join sends is its own, current, and binds nothing. */
export const STANDING_ALREADY_JOINED = "standing_invite_already_joined";

/**
 * What `join --standing` says of the refusals its report-in can give that a
 * person coming back to a conversation needs in plain words, beyond the
 * sentence the refusal table holds for each.
 */
export const STANDING_SENTENCES: OwnSentences<
  "report_in",
  | "enrolment_code_invalid"
  | "standing_invite_no_position"
  | "standing_invite_outdated"
  | "standing_invite_direct_not_allowed"
  | "standing_invite_issuer_gone"
> = {
  enrolment_code_invalid:
    "The server knows no standing invite by the text this join sent. Check that POLITBURO_STANDING_INVITE holds the whole invite, and the server and workspace beside it are the ones it was issued for. Where the environment's proxy holds the invite and the variable holds a placeholder, check that the proxy keeps its secret for this server's host, since a placeholder it does not fill reaches the server as it is.",
  standing_invite_no_position:
    "Every seat this standing invite covers is held by a session heard from lately, so this join took none. One of them may be this same session from before its machine was replaced. Where the line above gives a time to try again, wait until that time and retry `politburo join --standing` yourself without waiting for another prompt. Where the server gives a reason instead: chain_draining, a seat is being drained, and its drain's end frees no place, so ask an owner or admin of the topology; held_by_another_credential, the seats are held by sessions that joined by another credential, which never fall silent for this invite, so ask a topology owner or admin which position to take; invite_expires_first, the invite ends before a seat comes free, so ask a topology owner or admin for a new one.",
  standing_invite_outdated:
    "Every position this standing invite covers is retired or gone, so it admits no one. Ask an owner or admin of the topology for a standing invite for a position it holds now, and put that in the environment's settings in this one's place.",
  standing_invite_direct_not_allowed:
    "The position this standing invite would give may now direct others, which the issuer did not allow when issuing it, so no session joins by it. Ask an owner or admin of the topology to issue one that allows it, or to say which position to take.",
  standing_invite_issuer_gone:
    "The person who issued this standing invite can no longer issue invites here, so it admits no one. Ask an owner or admin of the topology for a new standing invite.",
};
