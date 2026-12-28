import { Secret, type TopologyName } from "@politburo/core";
import { z } from "zod";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { ENV, type Server } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { shellWord } from "../hook/shell-word.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { STANDING_INVITE } from "../standing/standing.ts";
import { when } from "../time-text/time-text.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { openOwner, topologyFrom } from "./owner.ts";

// An owner's side of a standing invite (#491): `issue-code --standing`, which
// issues one and prints the settings for an environment with the line that
// tells a session to join; `standing-invites`, the owner's list, which never
// shows an invite's text; and `revoke-invite`, which stops new joins.
//
// The routes are #490's, not yet built. The operations and the fields here are
// the shapes the design names, under names the CLI chose and sent to the
// routes' builder, so a change to them is a change in this file alone.

/** The longest lifetime an owner may give, as the design bounds it. */
const DAYS_MAX = 365;
const DAY_MS = 86_400_000;
// A whole number as a person types it, from 1, in plain digits.
const WHOLE = /^[1-9][0-9]{0,8}$/;
// A setting's value as it goes on one line of an environment's settings: no space and no control character.
const SETTING_VALUE = /^[^\s\p{Cc}]+$/u;
// An id as the core makes one: 1 to 64 ASCII letters, digits, '_' and '-', starting with a letter or a digit.
const INVITE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** What a standing invite admits: one position, or any of a role's positions in a team up to a number held at once, its seats. */
export type StandingPlace =
  | { readonly kind: "position"; readonly position: string; readonly named: string }
  | { readonly kind: "role"; readonly team: string; readonly role: string; readonly seats: number | undefined };

/** The issued invite, its text wrapped as it is read, so nothing but the one line meant for it can print it. */
type Issued = {
  readonly invite: string;
  readonly code: Secret<string>;
  readonly topology: string;
  readonly positions: readonly string[];
  readonly expiresAt: number;
  readonly team?: string | undefined;
  readonly role?: string | undefined;
  readonly seats?: number | undefined;
};

const issued: z.ZodType<Issued, unknown> = z
  .object({
    invite: z.string(),
    code: z.string(),
    topology: z.string(),
    positions: z.array(z.string()),
    expiresAt: z.number(),
    team: z.string().optional(),
    role: z.string().optional(),
    seats: z.number().optional(),
  })
  .transform(({ code, ...rest }): Issued => ({ ...rest, code: new Secret(code) }));

/** The options of `issue-code --standing` beside issue-code's own, read only with it. */
export type StandingGiven = {
  readonly seats: string | undefined;
  readonly days: string | undefined;
  readonly replaces: string | undefined;
  readonly allowDirect: boolean;
};

/** The usage error for what was given, or undefined when it may be issued; nothing given is repeated. */
export function standingUsage(given: StandingGiven & { readonly forRole: boolean }): string | undefined {
  if (given.seats !== undefined && !given.forRole) return "--seats goes with --team and --role.";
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
  if (given.allowDirect && given.forRole && Number(given.seats) !== 1) {
    return "--allow-direct holds one seat: an invite to a role that may direct takes --seats 1.";
  }
  return undefined;
}

/** A role's seats in words; a server that names none leaves them to its own default. */
function seatsOf(seats: number | undefined): string {
  if (seats === undefined) return "the seats the server gave";
  return seats === 1 ? "one seat" : `${seats} seats`;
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
  given: { readonly commandId: string; readonly place: StandingPlace } & StandingGiven,
): Promise<ExitCode> {
  const { io, json, server, credential, topology, place } = { ...call, place: given.place };
  const result = await callRetrying(
    {
      server,
      operation: "issue_standing_invite",
      body: {
        commandId: given.commandId,
        topology,
        ...(place.kind === "position"
          ? { position: place.position }
          : { team: place.team, role: place.role, ...(place.seats === undefined ? {} : { seats: place.seats }) }),
        ...(given.days === undefined ? {} : { lifetime: Number(given.days) * DAY_MS }),
        ...(given.replaces === undefined ? {} : { replaces: given.replaces }),
        ...(given.allowDirect ? { allowDirect: true } : {}),
      },
      credential,
      answer: issued,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
  const invite = result.value;
  // A command id names one command: reused for other places, the server gives back the first one's invite.
  const same =
    invite.topology === topology &&
    (place.kind === "position"
      ? invite.positions.length === 1 && invite.positions[0] === place.position && invite.team === undefined
      : invite.team === place.team &&
        invite.role === place.role &&
        (place.seats === undefined || invite.seats === undefined || invite.seats === place.seats));
  if (!same) {
    return failUsage(io, {
      json,
      message: "That --command-id issued a standing invite for other places: give a new id, or none.",
    });
  }
  // The code goes into a setting's line, so one that would break the line, or
  // add another setting under it, is never printed as one.
  if (call.version !== undefined && !SETTING_VALUE.test(invite.code.reveal())) {
    io.stderr(
      `politburo: the server gave standing invite ${visibleLine(invite.invite)} a text that cannot be written as a setting, so none is printed. Revoke it with ${io.cli} revoke-invite ${visibleLine(invite.invite)} --topology ${topology}.\n`,
    );
    return EXIT.fault;
  }
  const text =
    call.version === undefined
      ? `${visibleJson({ ...invite, code: invite.code.reveal() })}\n`
      : settingsText({ server, topology, invite, place, version: call.version });
  const written = await io.print(text);
  if (written !== "written") {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "not_printed", invite: invite.invite, reason: written.unwritten } })}\n`
        : `politburo: standing invite ${visibleLine(invite.invite)} was issued but could not be written to standard output (${written.unwritten}). Revoke it with ${io.cli} revoke-invite ${visibleLine(invite.invite)} --topology ${topology}, and issue another.\n`,
    );
    return EXIT.fault;
  }
  if (!json) {
    io.stderr(
      `Standing invite ${visibleLine(invite.invite)} expires at ${when(invite.expiresAt)}. ${io.cli} standing-invites --topology ${topology} lists it, and ${io.cli} revoke-invite ${visibleLine(invite.invite)} --topology ${topology} stops new joins by it.\n`,
    );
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
  const places =
    place.kind === "position"
      ? `position ${place.named}`
      : `the role of ${visibleLine(place.role)} in team ${visibleLine(place.team)}, ${seatsOf(invite.seats)} among its ${invite.positions.length === 1 ? "one position" : `${invite.positions.length} positions`}`;
  return [
    `Standing invite ${visibleLine(invite.invite)} admits sessions to ${places}, of topology ${topology}. Give the environment these four settings, ${STANDING_INVITE} as a secret allowed for this server's host alone; the other three are not secret:`,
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

const listed = z.object({
  invites: z.array(
    z.object({
      invite: z.string(),
      positions: z.array(z.string()),
      expiresAt: z.number(),
      position: z.string().optional(),
      team: z.string().optional(),
      role: z.string().optional(),
      seats: z.number().optional(),
      lastUsedAt: z.number().optional(),
      revokedAt: z.number().optional(),
      replaces: z.string().optional(),
      refused: z.string().optional(),
    }),
  ),
});

/** `politburo standing-invites`: the standing invites of a topology, never their text. */
export async function standingInvites(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args: [...args, "-"], options: LIST_OPTIONS, what: "nothing" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok || options.value.argument !== "-") {
    return failUsage(io, { json, message: options.ok ? "standing-invites takes no argument." : options.error.message });
  }
  const values = options.value.values;
  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "list_standing_invites",
      body: { topology: topology.value },
      credential: owner.value.credential,
      answer: listed,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
  const { invites } = result.value;
  if (json) return printAnswer(io, { text: `${visibleJson(result.value)}\n`, json });
  if (invites.length === 0) {
    return printAnswer(io, { text: `Topology ${topology.value} has no standing invites.\n`, json });
  }
  // Every field is the server's text, so each is shown with its control characters escaped.
  const lines = invites.map((invite) => {
    const places =
      invite.team !== undefined && invite.role !== undefined
        ? `role ${visibleLine(invite.role)} in team ${visibleLine(invite.team)}, ${seatsOf(invite.seats)}`
        : `position ${visibleLine(invite.position ?? invite.positions[0] ?? "")}`;
    const state =
      invite.revokedAt === undefined
        ? `expires ${when(invite.expiresAt)}`
        : `revoked ${when(invite.revokedAt)}, admits no one new`;
    return [
      visibleLine(invite.invite),
      places,
      `positions ${invite.positions.map(visibleLine).join(", ")}`,
      state,
      invite.lastUsedAt === undefined ? "never used" : `last used ${when(invite.lastUsedAt)}`,
      ...(invite.replaces === undefined ? [] : [`replaces ${visibleLine(invite.replaces)}`]),
      ...(invite.refused === undefined ? [] : [`refused: ${visibleLine(invite.refused)}`]),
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

const revoked = z.object({ invite: z.string(), revokedAt: z.number() });

/**
 * `politburo revoke-invite <id>`: stops new joins by a standing invite. The
 * sessions that joined by it stay until they leave. Each run is one call under
 * a new command id: a run whose answer was lost revoked it, and running it again
 * is answered as the server answers a revoke of a revoked invite.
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
      answer: revoked,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
  const done = result.value;
  return printAnswer(io, {
    text: json
      ? `${visibleJson(done)}\n`
      : `Revoked standing invite ${visibleLine(done.invite)} at ${when(done.revokedAt)}: it admits no new session, and the sessions that joined by it stay until they leave.\n`,
    json,
    taken: {
      said: `standing invite ${visibleLine(done.invite)} was revoked.`,
      fields: { invite: done.invite, revokedAt: done.revokedAt },
    },
  });
}
