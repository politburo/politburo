import {
  type IssuedStandingInviteAnswer,
  issuedStandingInviteAnswer,
  type ListedStandingInviteAnswer,
  listedStandingInvitesAnswer,
  revokedStandingInviteAnswer,
  Secret,
  type StandingInviteCoversAnswer,
  type TopologyName,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import type { z } from "zod";
import { type Options, parseOptions, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { ENV, type Server } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { shellWord } from "../hook/shell-word.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import type { OwnSentences } from "../refusal/refusal.ts";
import { STANDING_INVITE } from "../standing/standing.ts";
import { when } from "../time-text/time-text.ts";
import { openOwner, topologyFrom } from "./owner.ts";

// An owner's side of a standing invite (#491): `issue-code --standing`, which
// issues one and prints the settings for an environment with the line that
// tells a session to join; `standing-invites`, the owner's list, which never
// shows an invite's text; and `revoke-invite`, which stops new joins.
//
// The routes are #490's: each answer is read with the core's own schema, so
// the CLI reads no field the route does not send.

/** The longest lifetime an owner may give, as the design bounds it. */
const DAYS_MAX = 365;
const DAY_MS = 86_400_000;
// A whole number as a person types it, from 1, in plain digits.
const WHOLE = /^[1-9][0-9]{0,8}$/;
// A setting's value as it goes on one line of an environment's settings: no space and no control character.
const SETTING_VALUE = /^[^\s\p{Cc}]+$/u;
// An id as the core makes one: 1 to 64 ASCII letters, digits, '_' and '-', starting with a letter or a digit.
const INVITE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * What a standing invite admits: one position, which the route takes by its
 * key and answers by its id, or any of a role's positions in a team up to a
 * number held at once, its seats.
 */
export type StandingPlace =
  | { readonly kind: "group"; readonly group: string; readonly seats: number }
  | { readonly kind: "position"; readonly key: string; readonly position: string; readonly named: string }
  | { readonly kind: "role"; readonly team: string; readonly role: string; readonly seats: number | undefined };

/** The issued invite, its text wrapped as it is read, so nothing but the one line meant for it can print it. */
type Issued = Omit<IssuedStandingInviteAnswer, "code"> & { readonly code: Secret<string> };

const issued: z.ZodType<Issued, unknown> = issuedStandingInviteAnswer.transform(
  ({ code, ...rest }): Issued => ({ ...rest, code: new Secret(code) }),
);

/** The options of `issue-code --standing` beside issue-code's own, read only with it. */
export type StandingGiven = {
  readonly seats: string | undefined;
  readonly days: string | undefined;
  readonly replaces: string | undefined;
  readonly allowDirect: boolean;
};

/** The usage error for what was given, or undefined when it may be issued; nothing given is repeated. */
export function standingUsage(
  given: StandingGiven & { readonly forGroup?: boolean; readonly forRole: boolean },
): string | undefined {
  if (given.seats !== undefined && !given.forRole && !given.forGroup)
    return "--seats goes with --team and --role or with --group.";
  if (given.seats === undefined && given.forRole) {
    return "A standing invite to a role takes --seats, how many of its positions its sessions may hold at once.";
  }
  if (given.seats !== undefined && !WHOLE.test(given.seats)) return "--seats takes a whole number, from 1, such as 3.";
  if (given.days !== undefined && (!WHOLE.test(given.days) || Number(given.days) > DAYS_MAX)) {
    return `--days takes a whole number of days, from 1 to ${DAYS_MAX}.`;
  }
  if (given.replaces !== undefined && !INVITE_ID.test(given.replaces)) {
    return "--replaces takes a standing invite's id, as standing-invites lists it.";
  }
  if (given.allowDirect && (given.forRole || given.forGroup) && Number(given.seats ?? 1) !== 1) {
    return "--allow-direct holds one seat: an invite to a role that may direct takes --seats 1.";
  }
  return undefined;
}

/** A role's seats in words. */
function seatsOf(seats: number): string {
  return seats === 1 ? "one seat" : `${seats} seats`;
}

/** Whether the server's answer covers the places asked, with the owner's word as given: a command id reused for others gives back the first one's invite. */
function coversAsked(
  covers: StandingInviteCoversAnswer,
  asked: StandingPlace & { readonly allowDirect: boolean },
): boolean {
  if (covers.direct !== (asked.allowDirect ? "allowed" : "not_allowed")) return false;
  if (asked.kind === "group")
    return covers.kind === "group" && covers.group === asked.group && covers.seats === asked.seats;
  if (asked.kind === "position") return covers.kind === "position" && covers.position === asked.position;
  return (
    covers.kind === "role" &&
    covers.team === asked.team &&
    covers.role === asked.role &&
    (asked.seats === undefined || covers.seats === asked.seats)
  );
}

/** Issues a standing invite and prints the settings for an environment, or with --json the answer. */
export async function issueStanding(
  call: {
    readonly io: PrintingIo;
    readonly json: boolean;
    readonly server: Server;
    readonly credential: Parameters<typeof callRetrying>[0]["credential"];
    readonly topology: TopologyName;
    /** The CLI version the join line names, or undefined with --json, which prints none. */
    readonly version: string | undefined;
  },
  given: {
    readonly commandId: string;
    /** Whether the id came from `--command-id`, under which a run may give back an earlier run's invite. */
    readonly commandIdFrom: "option" | "new";
    readonly place: StandingPlace;
  } & StandingGiven,
): Promise<ExitCode> {
  const { io, json, server, credential, topology, place } = { ...call, place: given.place };
  const result = await callRetrying(
    {
      server,
      operation: "issue_standing_invite",
      body: {
        commandId: given.commandId,
        topology,
        covers: {
          ...(place.kind === "position"
            ? { kind: "position", position: place.key }
            : place.kind === "group"
              ? { kind: "group", group: place.group, seats: place.seats }
              : {
                  kind: "role",
                  team: place.team,
                  role: place.role,
                  ...(place.seats === undefined ? {} : { seats: place.seats }),
                }),
          ...(given.allowDirect ? { direct: "allowed" } : {}),
        },
        ...(given.days === undefined ? {} : { lifetime: Number(given.days) * DAY_MS }),
        ...(given.replaces === undefined ? {} : { replaces: given.replaces }),
      },
      credential,
      answer: issued,
    },
    io.sleep,
  );
  if (result.kind !== "ok")
    return failCall(io, { json, failure: result, caller: "person", sentences: ISSUE_SENTENCES });
  const invite = result.value;
  const { covers } = invite;
  if (invite.topology !== topology || !coversAsked(covers, { ...place, allowDirect: given.allowDirect })) {
    return failUsage(io, {
      json,
      message: `That --command-id issued a standing invite for ${covers.kind === "group" ? "a group" : "other positions"}. Give a new id, or none.`,
    });
  }
  // The code goes into a setting's line, so one that would break the line, or
  // add another setting under it, is never printed as one.
  if (call.version !== undefined && !SETTING_VALUE.test(invite.code.reveal())) {
    io.stderr(
      `politburo: the server gave standing invite ${visibleLine(invite.id)} a text that cannot be written as a setting, so none is printed. Revoke it with ${io.cli} revoke-invite ${visibleLine(invite.id)} --topology ${topology}.\n`,
    );
    return EXIT.fault;
  }
  const text =
    call.version === undefined
      ? `${visibleJson({ ...invite, code: invite.code.reveal() })}\n`
      : settingsText({ server, topology, invite: { ...invite, covers }, place, version: call.version });
  const written = await io.print(text);
  if (written !== "written") {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "not_printed", invite: invite.id, reason: written.unwritten } })}\n`
        : `politburo: standing invite ${visibleLine(invite.id)} was issued but could not be written to standard output (${written.unwritten}). Revoke it with ${io.cli} revoke-invite ${visibleLine(invite.id)} --topology ${topology}, and issue another.\n`,
    );
    return EXIT.fault;
  }
  if (!json) {
    io.stderr(
      `Standing invite ${visibleLine(invite.id)} expires at ${when(invite.expiresAt)}. ${io.cli} standing-invites --topology ${topology} lists it, and ${io.cli} revoke-invite ${visibleLine(invite.id)} --topology ${topology} stops new joins by it.\n`,
    );
    if (given.commandIdFrom === "option") {
      io.stderr(
        "Under a --command-id an earlier run used, this is that run's invite, with the expiry it was issued with, and no new one: give a new id, or none, for another.\n",
      );
    }
  }
  return EXIT.ok;
}

/**
 * The settings an environment is given, one to a line as an environment file
 * takes them, and the line a person puts in the prompt that tells a session
 * to join. The invite is the one secret among them.
 */
function settingsText(given: {
  readonly server: Server;
  readonly topology: TopologyName;
  readonly invite: Issued;
  readonly place: StandingPlace;
  readonly version: string;
}): string {
  const { server, topology, invite, place } = given;
  const covers = invite.covers;
  const places =
    covers.kind === "position"
      ? `position ${place.kind === "position" ? place.named : visibleLine(covers.position)}`
      : covers.kind === "group"
        ? `group ${visibleLine(covers.group)}, ${seatsOf(covers.seats)}`
        : `the role of ${visibleLine(covers.role)} in team ${visibleLine(covers.team)}, ${seatsOf(covers.seats)} among its ${covers.positions.length === 1 ? "one position" : `${covers.positions.length} positions`}`;
  return [
    `Standing invite ${visibleLine(invite.id)} admits sessions to ${places}, of topology ${topology}. Give the environment these four settings, ${STANDING_INVITE} as a secret allowed for this server's host alone; the other three are not secret:`,
    "",
    `${STANDING_INVITE}=${invite.code.reveal()}`,
    `${ENV.url}=${server.base}`,
    `${ENV.workspace}=${server.workspace}`,
    `${ENV.topology}=${topology}`,
    "",
    "A session joins only when it is told to. Put this command in the prompt that tells it to:",
    "",
    `npx -y ${shellWord(`@politburo/cli@${given.version}`)} join --standing`,
    "",
  ].join("\n");
}

const LIST_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  topology: { type: "string" },
} as const;

/** The options `standing-invites` parses, which its help is made from. */
export const STANDING_INVITES_OPTIONS: Options = LIST_OPTIONS;

/** An invite's covered places on a line of the list. */
function placesOf(covers: StandingInviteCoversAnswer): string {
  const word = covers.direct === "allowed" ? ", may direct" : "";
  if (covers.kind === "group")
    return `group ${visibleLine(covers.group)}, role ${visibleLine(covers.role)}, ${seatsOf(covers.seats)}${word}`;
  return covers.kind === "position"
    ? `position ${visibleLine(covers.position)}${word}`
    : `role ${visibleLine(covers.role)} in team ${visibleLine(covers.team)}, ${seatsOf(covers.seats)}${word}  positions ${covers.positions.map(visibleLine).join(", ")}`;
}

/** What issuing says of a refusal whose remedy is an option of this command, beyond the table's sentence. */
const ISSUE_SENTENCES: OwnSentences<"issue_standing_invite", "standing_invite_direct_not_allowed"> = {
  standing_invite_direct_not_allowed:
    "A position this invite covers may direct others, which a standing invite admits only with the topology owner's word: issue it again with --allow-direct, and for a role also --seats 1, since an invite that may direct holds one seat.",
};

/** `politburo standing-invites`: the standing invites of a topology, never their text. */
export async function standingInvites(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, LIST_OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const invites: ListedStandingInviteAnswer[] = [];
  let after = 0;
  let more = true;
  while (more) {
    const result = await callRetrying(
      {
        server: owner.value.server,
        operation: "list_standing_invites",
        body: { topology: topology.value, after },
        credential: owner.value.credential,
        answer: listedStandingInvitesAnswer,
      },
      io.sleep,
    );
    if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
    invites.push(...result.value.invites);
    // A cursor that does not move would ask for the same page for ever.
    if (result.value.more && result.value.next <= after) {
      io.stderr("politburo: the server gave a next page at or before the one it answered.\n");
      return EXIT.fault;
    }
    after = result.value.next;
    more = result.value.more;
  }
  if (json) return printAnswer(io, { text: `${visibleJson({ invites })}\n`, json });
  if (invites.length === 0) {
    return printAnswer(io, { text: `Topology ${topology.value} has no standing invites.\n`, json });
  }
  // Every field is the server's text, so each is shown with its control characters escaped.
  const now = io.now();
  const lines = invites.map((invite) => {
    // A join is refused for a revoke or a replacement first, then an expiry, so the `direct` mark, which stands
    // beside them, is named only for an invite that would otherwise admit one. An owner's revoke and the
    // replacement that followed it are each named; a server from before #493's second change gives a
    // replacement as a revoke.
    const closed = [
      ...(invite.revokedAt === undefined ? [] : [`revoked ${when(invite.revokedAt)}`]),
      ...(invite.replaced === undefined
        ? []
        : [`replaced ${when(invite.replaced.at)} by ${visibleLine(invite.replaced.by)}`]),
    ];
    const ended = closed.length > 0 || invite.expiresAt <= now;
    const state =
      closed.length > 0
        ? `${closed.join(", ")}, admits no one new`
        : invite.expiresAt <= now
          ? `expired ${when(invite.expiresAt)}, admits no one new`
          : `expires ${when(invite.expiresAt)}`;
    return [
      visibleLine(invite.id),
      placesOf(invite.covers),
      state,
      invite.lastJoinedAt === undefined
        ? "never joined"
        : `${invite.joins === 1 ? "one join" : `${invite.joins} joins`}, the last ${when(invite.lastJoinedAt)}`,
      ...(invite.refused === undefined || ended
        ? []
        : ["refuses every join: its role holds a direct grant, and it was issued without --allow-direct"]),
    ].join("  ");
  });
  return printAnswer(io, { text: `${lines.join("\n")}\n`, json });
}

const REVOKE_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  topology: { type: "string" },
} as const;

/** The options `revoke-invite` parses, which its help is made from. */
export const REVOKE_INVITE_OPTIONS: Options = REVOKE_OPTIONS;

/**
 * `politburo revoke-invite <id>`: stops new joins by a standing invite. The
 * sessions that joined by it stay until they leave. Each run is one call under
 * a new command id: a run whose answer was lost revoked it, and running it again
 * is refused `standing_invite_already_revoked`, whose sentence says so.
 */
export async function revokeInvite(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: REVOKE_OPTIONS, what: "a standing invite's id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument } = options.value;
  // Not repeated: what was given may be the invite's text, pasted in the wrong place.
  if (!INVITE_ID.test(argument)) {
    return failUsage(io, {
      json,
      message: `Give the invite's id, as ${io.cli} standing-invites lists it, never its text.`,
    });
  }
  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "revoke_standing_invite",
      body: { commandId: io.newCommandId(), topology: topology.value, invite: argument },
      credential: owner.value.credential,
      answer: revokedStandingInviteAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
  const done = result.value;
  return printAnswer(io, {
    text: json
      ? `${visibleJson(done)}\n`
      : `Revoked standing invite ${visibleLine(done.invite)}: it admits no new session, and the sessions that joined by it stay until they leave. \`${io.cli} issue-code --standing <position> --replaces ${visibleLine(done.invite)} --topology ${topology.value}\` keeps their seats. For a role, replace <position> with --team <team> --role <role> --seats <n>. For a group, use --group <team/name> --seats <n>. A new invite without --replaces cannot take those seats. For a numbered position only, an enrolment code from \`${io.cli} issue-code <position> --topology ${topology.value}\` takes that seat.\n`,
    json,
    taken: { said: `standing invite ${visibleLine(done.invite)} was revoked.`, fields: { invite: done.invite } },
  });
}
