import { type TopologyPlanAnswer, topologyPlanAnswer, unreachable, visibleJson, visibleLine } from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { age, when } from "../time-text/time-text.ts";
import {
  drainLimitFrom,
  drainWithinText,
  olderServerSentence,
  type Termination,
  terminationFrom,
  topologyDocumentFrom,
} from "./apply.ts";
import { openOwner } from "./owner.ts";

// `politburo plan <file>`: reads a topology file as apply does and asks the
// server what applying it over the topology's current version would change
// and reach, without applying it. A read: it sends no command id, so running
// it twice asks twice, and stores nothing. It prints the hash an apply may
// name with --plan-hash, so the apply is refused if the topology or the file
// moved after the plan was read.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  terminate: { type: "string", multiple: true },
  "terminate-removed": { type: "boolean" },
  "drain-within": { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const PLAN_OPTIONS: Options = OPTIONS;

export async function plan(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "the topology file's path" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument: path } = options.value;

  const terminate = terminationFrom(values);
  if (!terminate.ok) return failUsage(io, { json, message: terminate.error.message });
  const drainLimit = drainLimitFrom(values["drain-within"]);
  if (!drainLimit.ok) return failUsage(io, { json, message: drainLimit.error.message });
  const document = await topologyDocumentFrom(path);
  if (!document.ok) return failUsage(io, { json, message: document.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "plan_topology",
      body: {
        topology: document.value.topology,
        document: document.value.json,
        ...(terminate.value === undefined ? {} : { terminate: terminate.value }),
        ...(drainLimit.value === undefined ? {} : { drainLimit: drainLimit.value }),
      },
      credential: owner.value.credential,
      answer: topologyPlanAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    const older = olderServerSentence({
      failure: result,
      terminate: terminate.value,
      drainLimit: drainLimit.value,
      what: "nothing was planned",
    });
    return failCall(io, {
      json,
      failure: result,
      caller: "person",
      sentences: { route_unknown: PLAN_ROUTE_UNKNOWN, ...older.sentences },
    });
  }
  return printAnswer(io, {
    text: json
      ? `${visibleJson(result.value)}\n`
      : describe(result.value, { terminate: terminate.value, drainLimit: drainLimit.value, now: io.now() }),
    json,
  });
}

/**
 * What `route_unknown` means to a plan. A server from #420 part 3c on gives it
 * to every request but a first apply, the owner's or that of a person allowed
 * workspaces of their own, in a workspace where no topology is applied. A
 * first apply needs no plan, so the sentence says that, and it asks for the
 * workspace's name first, since an owner who mistyped it and applied would
 * start a workspace by the wrong name.
 */
export const PLAN_ROUTE_UNKNOWN =
  "The server has no such route, which is also its answer in a workspace where no topology is applied yet. First check that POLITBURO_WORKSPACE or --workspace names the workspace you mean, and that POLITBURO_URL is the server's base URL, without /w/<workspace>. A person also checks that they hold a role there, since a server answers so for a workspace it does not show you. Only the server's owner, or a person the server's owner allows workspaces of their own, applies the first topology, and a first apply needs no plan: run politburo apply on the file only to start a new workspace by that name. If all of these are right, check that the server runs a version of Politburo with this command.";

/** How each change reads, after the key it names when it names one. */
const CHANGE_WORDS: Readonly<Record<TopologyPlanAnswer["changes"][number]["change"], string>> = {
  position_added: "added",
  position_removed: "removed",
  position_role_changed: "role changed",
  teams: "the teams change",
  memberships: "the roles held in a team change",
  roles: "the roles or their grants change",
  limits: "the send limits change",
};

type ListedChange = TopologyPlanAnswer["changes"][number];

function changeLine({ change, key }: ListedChange): string {
  return key === undefined ? CHANGE_WORDS[change] : `${visibleLine(key)} ${CHANGE_WORDS[change]}`;
}

type ListedSetting = NonNullable<ListedChange["settings"]>[number];
type ListedStanding = ListedSetting["before"];

// Each limit set differently at one place, as an owner about to apply needs it
// (#381, step 4): where, which, what it was and what it becomes, as in
// `team t: pair_per_hour 3 → none`. A server from #381's step 3 gives a change
// of limits with no settings, and then only that the limits change is said.
function settingLine({ place, limit, before, after }: ListedSetting): string {
  const where = place.kind === "topology" ? "the topology" : `team ${visibleLine(place.team)}`;
  return `${where}: ${limit} ${standingText(before)} → ${standingText(after)}`;
}

// What a limit is at its place, and, when the place does not set it itself,
// what gives it: a team above, the topology's top level or the default.
function standingText(standing: ListedStanding): string {
  switch (standing.kind) {
    case "set":
      return limitText(standing.value);
    case "team":
      return `team ${visibleLine(standing.team)}'s, ${limitText(standing.value)}`;
    case "topology":
      return `the topology's, ${limitText(standing.value)}`;
    case "default":
      return `the default, ${limitText(standing.value)}`;
    default:
      return unreachable(standing);
  }
}

/** A limit's value, a count in groups of three digits, as `5,000`, or `none` for no bound. */
function limitText(value: number | "none"): string {
  return value === "none" ? "none" : String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// The core accepts group edits at plan time. For other changes, whether an
// apply over the base goes through, and at which change it is refused, is
// read from the marks alone: the first refused is the refusal's detail. A
// server from before marks gives none, and then neither is known here; nor
// is it when only some changes are marked, since a change with no mark may
// be the one an apply refuses at.
function verdict(planned: TopologyPlanAnswer): readonly string[] {
  const over = `An apply over version ${planned.baseVersion}`;
  // A change to a group is accepted if planning succeeded. It has no position mark.
  if (planned.changes.length === 0) return [`${over} takes every change.`];
  const unmarked = planned.changes.filter(({ mark }) => mark === undefined).length;
  if (unmarked === planned.changes.length) {
    return [`This server marks no change, so whether ${over.toLowerCase()} takes them is not known.`];
  }
  if (unmarked > 0) {
    return [`This server leaves some changes unmarked, so whether ${over.toLowerCase()} takes them is not known.`];
  }
  const refused = planned.changes.find(({ mark }) => mark === "refused");
  return [
    refused === undefined
      ? `${over} takes every change.`
      : `${over} refuses this file, at its first change refused: ${changeLine(refused)}.`,
  ];
}

type ListedDirective = NonNullable<TopologyPlanAnswer["consequences"]["standingDirectives"]>[number];

// A directive no grant of the new version covers, which may be because the
// file moves its recipient rather than removes a grant, is named by its
// message, its sender and its recipient, never by its body, which a plan does
// not carry. A server from before #206 gives no list, and then it is not known.
function standingLines(directives: readonly ListedDirective[] | undefined): readonly string[] {
  if (directives === undefined) return ["Directives that no grant in the file covers: not known from this server."];
  if (directives.length === 0) return ["Directives that no grant in the file covers: none."];
  return [
    "Directives that no grant in the file covers, which still stand:",
    ...directives.map(
      ({ message, sender, recipient, sentAt }) =>
        `  ${visibleLine(message)} from ${visibleLine(sender.key)} to ${visibleLine(recipient.key)}, sent ${when(sentAt)}`,
    ),
  ];
}

type ListedDrain = NonNullable<TopologyPlanAnswer["consequences"]["draining"]>[number];

// A position that drains is of no version the plan lists, since an earlier
// apply retired its key, so it has lines of its own, each with when its drain
// began. A server from before #257 gives no list, and then it is not known.
function drainingLines(draining: readonly ListedDrain[] | undefined): readonly string[] {
  if (draining === undefined) return ["Positions draining: not known from this server."];
  if (draining.length === 0) return ["Positions draining: none."];
  return [
    "Positions draining, whose sessions may still be handing their work over:",
    ...draining.map(({ key, since }) => `  ${visibleLine(key)} since ${when(since)}`),
  ];
}

// A removal refused is refused for what its position holds, which the plan
// lists among the positions: a session bound first, as the apply's refusal
// names it, then mail. Only a removal refused names it; one taken holds
// neither, and an apply retires it.
function holds(change: ListedChange, positions: TopologyPlanAnswer["consequences"]["positions"]): string {
  // A key added is refused only while the position it had before drains, which the plan lists under the positions draining.
  if (change.change === "position_added" && change.mark === "refused") {
    return ", the position it had before is still draining: once its drain ends, the key is taken";
  }
  if (change.change !== "position_removed" || change.mark !== "refused") return "";
  const holding = positions.find(({ key }) => key === change.key);
  if (holding === undefined) return "";
  if (holding.bound) return ", a session was bound to it";
  return holding.outstanding > 0 ? ", it holds mail" : "";
}

type ListedPosition = TopologyPlanAnswer["consequences"]["positions"][number];

// The keys an apply with these options would terminate, so an owner who gave
// --terminate-removed sees which keys it names before applying. A key no
// session holds is in the list too, as the apply resolves it, though it is
// retired at once either way. Nothing is said without either option.
function terminationLines(positions: readonly ListedPosition[], terminate: Termination | undefined): readonly string[] {
  if (terminate === undefined) return [];
  const keys =
    terminate === "removed" ? positions.filter(({ fate }) => fate === "removed").map(({ key }) => key) : terminate;
  return [`Keys to terminate: ${keys.map(visibleLine).join(", ") || "none, as the file removes none"}.`];
}

// What an apply would do to a position it removes, as the apply decides it: a
// key no session holds retires at once, named to terminate or not, and its
// uncollected mail goes back to its senders; one a session holds drains, its
// session handing its mail over and what it has not collected by the end
// going back, unless it is named to terminate, when its session is cut off
// and its uncollected mail goes back at once. Only mail no session collected,
// acking its receipt, goes back (#326), so where some open mail was collected
// the line gives both counts. A draining position still takes mail, from a
// supervisor whose grant reaches it and from the owners (#257), so its line
// always says that what is not collected by the end goes back, with how much
// is not collected now beside it. A server from before #326 gives no count of uncollected mail,
// and then the line says so without a number, as it does for a count above
// the open count, which no server should give. A server from before #259
// gives no ending, and then nothing is said. A kept position is not ended.
// When its session was last heard from reads as the owner's list of
// positions reads it.
function endingOf(
  { key, fate, bound, outstanding, uncollected, ending, lastHeardAt }: ListedPosition,
  now: number,
): string {
  if (fate !== "removed" || ending === undefined) return "";
  const counted = uncollected !== undefined && uncollected <= outstanding ? uncollected : undefined;
  const heard =
    lastHeardAt === undefined ? "" : `, its session last heard ${age(now - lastHeardAt)} ago at ${when(lastHeardAt)}`;
  if (!bound) return `, retired at once${goingBack(outstanding, counted)}`;
  if (ending === "drain" && key.includes("."))
    return `, left to drain, all unfinished mail going back at the end, including mail already taken${heard}`;
  return ending === "drain"
    ? `, left to drain, its session handing its mail over${leftOver(outstanding, counted)}${heard}`
    : `, terminated at once, its session cut off${goingBack(outstanding, counted)}${heard}`;
}

// The part of a removed position's line that says which of its open mail goes
// back once it retires: nothing for none open, every delivery where none was
// collected, both counts where some was, and words without a number for a
// server that gives no count of uncollected mail.
function goingBack(outstanding: number, uncollected: number | undefined): string {
  if (outstanding === 0) return "";
  if (uncollected === undefined) return ", what of its open mail no session collected going back to its senders";
  const open = outstanding === 1 ? "its 1 delivery open" : `its ${outstanding} deliveries open`;
  const senders = uncollected === 1 ? "its sender" : "their senders";
  if (uncollected === outstanding) return `, ${open} going back to ${senders}`;
  if (uncollected === 0)
    return `, ${open}, ${outstanding === 1 ? "collected and not going back" : "all collected and none going back"}`;
  return `, ${open}, ${uncollected} not collected and going back to ${senders}`;
}

// The part of a draining position's line that says what of its mail goes
// back at the end of its drain: what its session has not collected by then,
// whatever is open now, since mail sent to it during the drain goes back too
// if it is not collected, with how much is not collected now where the
// server counts it and some mail is open.
function leftOver(outstanding: number, uncollected: number | undefined): string {
  const back = " and what it has not collected by the end going back to its senders";
  if (outstanding === 0 || uncollected === undefined) return back;
  return `${back}, ${uncollected === 0 ? "none" : uncollected} not collected now`;
}

// The version it would replace, the changes, each marked, whether an apply
// would take them, a line per position of that version with what it holds,
// the keys to terminate it was given, as resolved against the positions the
// file removes, the positions that drain, and last the hash, the one line
// apply needs.
function describe(
  planned: TopologyPlanAnswer,
  {
    terminate,
    drainLimit,
    now,
  }: { readonly terminate: Termination | undefined; readonly drainLimit: number | undefined; readonly now: number },
): string {
  const groups = planned.groups ?? [];
  const changed = planned.changes.length > 0 || groups.some((group) => group.change !== "kept");
  const { positions, olderCharters, standingDirectives, draining } = planned.consequences;
  const mail = (count: number) => (count === 1 ? "1 delivery open" : `${count} deliveries open`);
  return [
    `Plan for topology ${visibleLine(planned.topology)} over version ${planned.baseVersion}.`,
    ...(planned.changes.length > 0 ? ["Changes:"] : changed ? [] : ["No change."]),
    ...planned.changes.flatMap((change) => [
      `  ${changeLine(change)}: ${change.mark ?? "not marked"}${holds(change, positions)}`,
      ...(change.settings ?? []).map((setting) => `    ${settingLine(setting)}`),
    ]),
    ...(groups.length > 0 ? ["Groups:"] : []),
    ...groups.map(({ key, role, ceiling, change, open }) => {
      const line = `  Group ${visibleLine(key)} · role ${visibleLine(role)} · up to ${ceiling} · ${change}`;
      if (open === undefined) return line;
      const count = `${line} · ${open} open`;
      if (change === "removed" || open < ceiling) return count;
      const leaving = open - ceiling + 1;
      return `${count}. No one joins until ${leaving === 1 ? "one leaves" : `${leaving} leave`}.`;
    }),
    ...(changed ? verdict(planned) : []),
    "Positions of that version:",
    ...positions.map(
      (position) =>
        `  ${visibleLine(position.key)} ${position.fate}, ${position.bound ? "a session bound" : "no session bound"}, ${mail(position.outstanding)}${endingOf(position, now)}`,
    ),
    ...terminationLines(positions, terminate),
    // The server refuses a limit with nothing to drain only when every change is taken, so a plan with a refused
    // change can carry a limit and drain nothing: the line is for a plan that leaves a session to drain.
    ...(drainLimit === undefined ||
    !positions.some((position) => position.fate === "removed" && position.ending === "drain" && position.bound)
      ? []
      : [
          `Each session left to drain has ${drainWithinText(drainLimit)} from the apply to hand over, then its drain expires and it is cut off. The hash covers the limit: apply with the same --drain-within.`,
        ]),
    `Sessions left on an older charter: ${
      olderCharters.map(({ key, generation }) => `${visibleLine(key)} (generation ${generation})`).join(", ") || "none"
    }.`,
    ...standingLines(standingDirectives),
    ...drainingLines(draining),
    `Plan hash: ${visibleLine(planned.hash)}`,
    "",
  ].join("\n");
}
