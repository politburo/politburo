import {
  type TakeOverAnswer,
  takeOverAnswer,
  type WorkspacePositionAnswer,
  type WorkspacePositionsAnswer,
  workspaceClosedAnswer,
  workspaceOpenedAnswer,
  workspacePositionsAnswer,
} from "@politburo/core";
import { z } from "zod";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { type CallResult, callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { WORKSPACE_SENTENCES } from "../refusal/refusal.ts";
import { when } from "../time-text/time-text.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { type Owner, openOwner } from "./owner.ts";

// `politburo workspace close` and `politburo workspace open`: the deployment's
// owner stops every session in the workspace and lets them come back (#455).
// Closing takes nothing away, no binding, code or mail, so opening needs no
// apply; it changes a role only where a topology has no owner who can sign
// in, such as after a removal closed the workspace, and then makes the
// deployment's owner one (#470 part 3). The server takes both from the deployment
// owner's token alone, and refuses every session while the workspace is
// closed.
//
// A close stops sessions that may be in the middle of work, so it shows
// first what it will stop and closes only when told twice: by `--yes`, or by
// "yes" at the terminal. With neither, it closes nothing.

const OPEN_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
} as const;

const CLOSE_OPTIONS = { ...OPEN_OPTIONS, yes: { type: "boolean" } } as const;

/** The options the command parses, which its help is made from: `close`'s, of which `open`'s are all but `--yes`. */
export const WORKSPACE_OPTIONS: Options = CLOSE_OPTIONS;

/**
 * The most pages of positions `workspace close` reads before it asks, as
 * `positions` reads at most its own: past it, the count it shows is a least.
 */
export const WORKSPACE_PAGES_MAX = 10;

/** What a person types at the question to close the workspace. */
export const CLOSE_ANSWER = "yes";

export async function workspace(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const [which, ...rest] = args;
  if (which === "close") return close(io, rest);
  if (which === "open") return open(io, rest);
  return failUsage(io, {
    json: rest.includes("--json") || which === "--json",
    message: `Name what to do: ${io.cli} workspace close, or ${io.cli} workspace open.`,
  });
}

async function close(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, CLOSE_OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const yes = options.value.yes === true;
  // JSON is for a script, which cannot answer a question.
  if (json && !yes) {
    return failUsage(io, { json, message: "Closed nothing: --json asks no question, so give --yes to close." });
  }
  const owner = await openOwner(io, options.value);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const listed = await stopped(io, owner.value);
  if (listed.kind === "failed")
    return failCall(io, { json, failure: listed.failure, caller: "person", sentences: WORKSPACE_SENTENCES });
  const { positions, more } = listed;
  const workspaceName = visibleLine(owner.value.server.workspace);
  if (!json) io.stderr(stopsText({ workspace: workspaceName, positions, more }));

  if (!yes) {
    if (!io.stdinIsTerminal || io.ask === undefined) {
      return failUsage(io, {
        json,
        message: `Closed nothing: there is no terminal to confirm at, so give --yes to close workspace ${workspaceName}.`,
      });
    }
    const answer = await io.ask(`Type ${CLOSE_ANSWER} to close workspace ${workspaceName}: `);
    if (answer?.trim() !== CLOSE_ANSWER) {
      return failUsage(io, { json, message: `Closed nothing: the answer was not ${CLOSE_ANSWER}.` });
    }
  }

  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "close_workspace",
      body: { commandId: io.newCommandId() },
      credential: owner.value.credential,
      answer: workspaceClosedAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok")
    return failCall(io, { json, failure: result, caller: "person", sentences: WORKSPACE_SENTENCES });
  const { closedAt } = result.value;
  return printAnswer(io, {
    text: json
      ? `${visibleJson({ closedAt, positions, more })}\n`
      : `Closed workspace ${workspaceName} at ${when(closedAt)}. Every session in it is refused, and told to stop, at its next call until ${io.cli} workspace open opens it again; the closing took nothing away.\n`,
    json,
    taken: {
      said: `workspace ${workspaceName} was closed at ${when(closedAt)}. Running workspace close again is refused, since it is closed already.`,
      fields: { closedAt },
    },
  });
}

async function open(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPEN_OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const owner = await openOwner(io, options.value);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "open_workspace",
      body: { commandId: io.newCommandId() },
      credential: owner.value.credential,
      answer: workspaceOpenedAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    const exit = failCall(io, { json, failure: result, caller: "person", sentences: WORKSPACE_SENTENCES });
    // A refusal as open already still made the takeovers missing there, and
    // names them (the owners' ruling on PR #478); the JSON error has them
    // among its fields already. A server from before the ruling names none,
    // and is not taken to have made none.
    if (!json && result.kind === "refused" && result.code === "workspace_already_open") {
      if (result.fields.takeOvers === undefined) io.stderr(UNTOLD_ROLES);
      else {
        const named = z.array(takeOverAnswer).safeParse(result.fields.takeOvers);
        if (named.success) io.stderr(takenOverText(named.data));
      }
    }
    return exit;
  }
  const { openedAt, takeOvers } = result.value;
  const workspaceName = visibleLine(owner.value.server.workspace);
  const given = takeOvers === undefined ? {} : { takeOvers };
  return printAnswer(io, {
    text: json
      ? `${visibleJson({ openedAt, ...given })}\n`
      : openedText({ cli: io.cli, workspace: workspaceName, openedAt, ...given }),
    json,
    taken: {
      said: `workspace ${workspaceName} was opened at ${when(openedAt)}${
        takeOvers === undefined || takeOvers.length === 0
          ? ""
          : `, and made the deployment's owner an owner of ${takeOvers.map(({ topology }) => `topology ${visibleLine(topology)}`).join(", ")}`
      }. Running workspace open again is refused, since it is open already.`,
      fields: { openedAt, ...given },
    },
  });
}

/** What the owner is told where a server from before the owners' ruling on PR #478 names no takeovers. */
const UNTOLD_ROLES = "This server does not say whether the opening changed a role.\n";

/**
 * What the owner is told of the topologies an opening gave to the
 * deployment's owner, each one no owner of which could sign in. The server
 * names every one given under the opening's id, so a retry after a lost
 * answer names what the first try gave too.
 */
function takenOverText(takeOvers: readonly TakeOverAnswer[]): string {
  if (takeOvers.length === 0) return "Every topology there has an owner who can sign in.\n";
  return [
    "It made the deployment's owner an owner of these topologies, as no owner of theirs could sign in:",
    ...takeOvers.map(
      ({ topology, from, reason }) =>
        `  topology ${visibleLine(topology)}: from ${visibleLine(from)}, ${reason === "removed" ? "who is removed" : "whom the directory never gave"}`,
    ),
  ]
    .map((line) => `${line}\n`)
    .join("");
}

/**
 * What the owner is told at the opening (the owners' ruling on PR #464). The
 * server says nothing of how a stopped session comes back, since nothing on
 * its side stands in the way: it is the stop a CLI keeps. This CLI's stop
 * ends at `join --again`; a released CLI's stop does not end, and a role's
 * invite does not bring it back, since its position is still bound and the
 * invite finds none free, or finds a free one and leaves the old mail unread.
 */
export function openedText(given: {
  readonly cli: string;
  readonly workspace: string;
  readonly openedAt: number;
  /** Absent from a server from before the owners' ruling on PR #478, which does not say. */
  readonly takeOvers?: readonly TakeOverAnswer[];
}): string {
  const { cli, workspace: name, openedAt, takeOvers } = given;
  const roles = takeOvers === undefined ? UNTOLD_ROLES : takenOverText(takeOvers);
  return [
    `Opened workspace ${name} at ${when(openedAt)}. The opening wakes nobody: run ${cli} positions --as-person --waiting for each topology to see whose mail waits with no session listening.\n`,
    roles,
    "A session on a CLI later than 0.21.0 comes back as itself, with its mail, when it runs join --again.\n",
    "A session on 0.21.0 or earlier keeps its stop, so it needs a new code from issue-code for its position, not a role's invite, which finds the position still bound, or binds a free one and leaves the old mail unread.\n",
  ].join("");
}

type Stopped =
  | { readonly kind: "listed"; readonly positions: readonly WorkspacePositionAnswer[]; readonly more: boolean }
  | {
      readonly kind: "failed";
      readonly failure: Exclude<CallResult<WorkspacePositionsAnswer>, { readonly kind: "ok" }>;
    };

/** Every position a close would stop, from the server, page by page up to {@link WORKSPACE_PAGES_MAX}. */
async function stopped(io: PrintingIo, owner: Owner): Promise<Stopped> {
  const positions: WorkspacePositionAnswer[] = [];
  let after = 0;
  for (let pages = 1; ; pages += 1) {
    const result = await callRetrying(
      {
        server: owner.server,
        operation: "workspace_positions",
        body: { after },
        credential: owner.credential,
        answer: workspacePositionsAnswer,
      },
      io.sleep,
    );
    if (result.kind !== "ok") return { kind: "failed", failure: result };
    positions.push(...result.value.positions);
    after = result.value.next;
    if (!result.value.more) return { kind: "listed", positions, more: false };
    if (pages === WORKSPACE_PAGES_MAX) return { kind: "listed", positions, more: true };
  }
}

/** What a close will stop, told before it asks: each position, and how many sessions were heard from lately. */
export function stopsText(given: {
  readonly workspace: string;
  readonly positions: readonly WorkspacePositionAnswer[];
  readonly more: boolean;
}): string {
  const { workspace: name, positions, more } = given;
  const least = more ? "at least " : "";
  const present = positions.filter((position) => position.present).length;
  const lines = [
    `Closing workspace ${name} stops every session in it: ${least}${positions.length} ${positions.length === 1 ? "position" : "positions"}, ${least}${present} with a session heard from lately.`,
    ...positions.map((position) => `  ${positionLine(position)}`),
  ];
  if (more) lines.push("  and more, which this list stops short of.");
  lines.push("The closing takes nothing away: no binding, code or mail.");
  return lines.map((line) => `${line}\n`).join("");
}

// Every field is the server's text, so each is shown with its control characters escaped.
function positionLine(position: WorkspacePositionAnswer): string {
  const named = `${visibleLine(position.topology)} ${visibleLine(position.key)} (${visibleLine(position.role)} in ${visibleLine(position.team)})`;
  const draining = position.drainingSince === undefined ? "" : `, draining since ${when(position.drainingSince)}`;
  if (position.generation === undefined) return `${named}: no session${draining}`;
  const heard =
    position.lastHeardAt === undefined ? "never heard from" : `last heard from at ${when(position.lastHeardAt)}`;
  return `${named}: ${position.present ? "a session heard from lately" : "a session"}, ${heard}${draining}`;
}
