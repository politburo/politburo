import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import {
  type AppliedTopologyAnswer,
  appliedTopologyAnswer,
  DRAIN_LIMIT_MAX,
  DRAIN_LIMIT_MIN,
  ok,
  parsePlainJson,
  parsePositionKey,
  REQUEST_BODY_MAX_BYTES,
  type Result,
  type TopologyName,
  topologyName,
} from "@politburo/core";
import type { Document } from "yaml";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { type UsageError, usage } from "../configuration/configuration.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { type CallFailure, failCall, failUsage } from "../failure/failure.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { inCommandForm } from "../refusal/refusal.ts";
import { errorCode } from "../state/state.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { openOwner } from "./owner.ts";

// `politburo apply <file>`: reads a topology file, YAML or JSON, and applies
// it. The core never reads YAML: the CLI parses the file and sends the
// document as JSON, and the core judges what it holds. The topology applied
// is the one the document names, since the core refuses a document that names
// another.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  "base-version": { type: "string" },
  "plan-hash": { type: "string" },
  fresh: { type: "boolean" },
  terminate: { type: "string", multiple: true },
  "terminate-removed": { type: "boolean" },
  "drain-within": { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const APPLY_OPTIONS: Options = OPTIONS;

/**
 * The largest topology file read, in bytes: the most the server reads of a
 * request (`REQUEST_BODY_MAX_BYTES`), so a file the server could take as JSON
 * is never refused here, and a larger one is refused before it is parsed.
 */
export const TOPOLOGY_FILE_MAX_BYTES: number = REQUEST_BODY_MAX_BYTES;

/**
 * The most times an anchored value may appear in a YAML file, where it stands
 * and through its aliases, each alias weighted by the aliases inside what it
 * names (the reader's `maxAliasCount`): so a few lines cannot expand into
 * more than the server takes. An anchor and 99 aliases of it are read.
 */
export const YAML_ALIAS_APPEARANCES_MAX = 100;

export async function apply(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "the topology file's path" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument: path } = options.value;

  const baseVersion = baseVersionFrom(values["base-version"]);
  if (!baseVersion.ok) return failUsage(io, { json, message: baseVersion.error.message });
  const planHash = planHashFrom(values["plan-hash"]);
  if (!planHash.ok) return failUsage(io, { json, message: planHash.error.message });
  const terminate = terminationFrom(values);
  if (!terminate.ok) return failUsage(io, { json, message: terminate.error.message });
  // Terminating cuts a session off for good, so it goes only on a plan the
  // owner has read: the hash covers which keys removed a session holds, and
  // the session at each key to terminate (#259). The server leaves the hash
  // optional, so this rule is the CLI's.
  if (terminate.value !== undefined && planHash.value === undefined) {
    return failUsage(io, { json, message: inCommandForm(TERMINATE_NEEDS_PLAN_HASH, io.cli) });
  }
  const drainLimit = drainLimitFrom(values["drain-within"]);
  if (!drainLimit.ok) return failUsage(io, { json, message: drainLimit.error.message });
  const document = await topologyDocumentFrom(path);
  if (!document.ok) return failUsage(io, { json, message: document.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const request = {
    topology: document.value.topology,
    baseVersion: baseVersion.value,
    document: document.value.json,
    ...(planHash.value === undefined ? {} : { planHash: planHash.value }),
    ...(terminate.value === undefined ? {} : { terminate: terminate.value }),
    ...(drainLimit.value === undefined ? {} : { drainLimit: drainLimit.value }),
  };
  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "apply_topology",
      body: { commandId: values.fresh === true ? io.newCommandId() : contentCommandId(request), ...request },
      credential: owner.value.credential,
      answer: appliedTopologyAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok")
    return failCall(io, {
      json,
      failure: result,
      caller: "person",
      rerun: values.fresh === true ? "fresh_apply" : "safe",
      ...olderServerSentence({
        failure: result,
        terminate: terminate.value,
        drainLimit: drainLimit.value,
        what: "nothing was applied",
      }),
    });
  const applied = result.value;
  return printAnswer(io, {
    text: json
      ? `${visibleJson(applied)}\n`
      : describe(applied, {
          cli: io.cli,
          ran: values.fresh === true ? "fresh" : "same_again",
          terminate: terminate.value,
          drainLimit: drainLimit.value,
        }),
    json,
    taken: {
      said:
        values.fresh === true
          ? `topology ${visibleLine(applied.topology)} was applied at version ${applied.version}. Do not run apply --fresh again: a run again is a new command, refused as a version conflict now that this version is applied.`
          : `topology ${visibleLine(applied.topology)} was applied at version ${applied.version}. Running apply again with the same file and options gives this answer back and applies nothing more.`,
      fields: { topology: applied.topology, version: applied.version },
    },
  });
}

/**
 * The command id of an apply, made from what it sends: a SHA-256 over the
 * topology, the base version and the document, and the plan's hash when one
 * is given, as 64 hex digits, which is an id. An apply with no hash keeps the
 * id it had before the hash existed, so a re-run of one sent then is still a
 * retry; one with a hash is a command of its own, since the server may refuse
 * it where the same apply with no hash goes through. So running apply again
 * with the same file, base and plan hash, after an answer that never arrived,
 * is a retry, and the server gives back what it did the first time rather
 * than refusing the topology as already applied; a changed file, base or
 * hash, or a hash added or left out, is a new command. A refusal is stored
 * like any outcome, so the same file, base and plan hash get the same
 * refusal again: `--fresh` sends a new
 * id instead, for a re-run after its cause is put right. No option names the
 * id itself, since one id reused for an edited file would give back the first
 * file's answer as if the second were applied.
 */
export function contentCommandId(request: {
  readonly topology: string;
  readonly baseVersion: number;
  readonly document: unknown;
  readonly planHash?: string;
  readonly terminate?: Termination;
  readonly drainLimit?: number;
}): string {
  const sent = [
    request.topology,
    request.baseVersion,
    request.document,
    ...(request.planHash === undefined ? [] : [request.planHash]),
    // In an object of its own, so `removed` never reads as a plan's hash.
    ...(request.terminate === undefined ? [] : [{ terminate: request.terminate }]),
    // So an apply with no limit keeps the id it had before limits existed, and one with a limit is a command of its own.
    ...(request.drainLimit === undefined ? [] : [{ drainLimit: request.drainLimit }]),
  ];
  return createHash("sha256").update(JSON.stringify(sent)).digest("hex");
}

/**
 * The keys removed that an apply or a plan terminates rather than leaves to
 * drain: `removed` for every key the file removes, or each key given, in the
 * order given (24 Dec 2026, #259). A key is checked here, so one mistyped is a
 * usage error and a server's refusal of `terminate` as a whole means only
 * that the server is older than the option.
 */
export type Termination = "removed" | readonly string[];

export const TERMINATE_NEEDS_PLAN_HASH =
  "--terminate and --terminate-removed need --plan-hash: run politburo plan on the same file with the same --terminate or --terminate-removed, read what it would cut off, and give the hash it prints.";

export function terminationFrom(values: {
  readonly terminate?: readonly string[] | undefined;
  readonly "terminate-removed"?: boolean | undefined;
}): Result<Termination | undefined, UsageError> {
  const keys = values.terminate ?? [];
  if (values["terminate-removed"] === true) {
    return keys.length === 0
      ? ok("removed")
      : usage("Give --terminate-removed for every key the file removes, or --terminate for each key, not both.");
  }
  if (keys.length === 0) return ok(undefined);
  for (const key of keys) {
    // The key is the person's own, but may be a paste gone wrong.
    if (!parsePositionKey(key).ok)
      return usage("--terminate takes a position's key, such as payments/worker, as plan prints it.");
  }
  return ok(keys);
}

/**
 * A server from before #259 reads a request with a strict schema, so it
 * refuses `terminate` itself as `request_invalid` at that one key, having
 * applied or planned nothing; one from before #297 refuses `drainLimit` the
 * same way. The keys and the limit were checked before the call, against the
 * same bounds the server keeps, so a server that takes the option does not
 * refuse them there.
 */
export function olderServerSentence(given: {
  readonly failure: CallFailure;
  readonly terminate: Termination | undefined;
  readonly drainLimit: number | undefined;
  readonly what: string;
}): { readonly sentences?: Readonly<Record<string, string>> } {
  const { failure, terminate, drainLimit, what } = given;
  if (failure.kind !== "refused" || failure.code !== "request_invalid") return {};
  const path = failure.fields.path;
  if (!Array.isArray(path) || path.length !== 1) return {};
  if (terminate !== undefined && path[0] === "terminate") {
    return {
      sentences: {
        request_invalid:
          drainLimit === undefined
            ? `The server is older than this CLI and takes no --terminate or --terminate-removed, so ${what}: on that server, leave both out, and every key the file removes that a session holds is left to drain.`
            : `The server is older than this CLI and takes no --terminate, --terminate-removed or --drain-within, so ${what}: on that server, leave them all out, and every key the file removes that a session holds is left to drain until its session hands over or a topology owner runs politburo end-drain.`,
      },
    };
  }
  if (drainLimit !== undefined && path[0] === "drainLimit") {
    return {
      sentences: {
        request_invalid: `The server is older than this CLI and keeps no limit on a drain, so ${what}: on that server, leave --drain-within out, and every drain lasts until its session hands over or a topology owner runs politburo end-drain.`,
      },
    };
  }
  return {};
}

/** The usage error for a drain limit, which names the bounds the server keeps. */
const DRAIN_WITHIN_USAGE = `--drain-within is how long each session the apply leaves to drain has to hand over, in whole minutes, hours or days, such as 90m, 12h, 1d12h or 7d: at least ${DRAIN_LIMIT_MIN / 60_000}m and at most ${DRAIN_LIMIT_MAX / 86_400_000}d.`;

/** Milliseconds in each unit `--drain-within` takes. */
const DRAIN_UNITS: Readonly<Record<"d" | "h" | "m", number>> = { d: 86_400_000, h: 3_600_000, m: 60_000 };

/**
 * The drain limit an apply or a plan gives, in milliseconds, from days, hours
 * and minutes written in that order, each at most once. It is checked against
 * the bounds the server keeps (the owners' ruling on #297), so a limit out of
 * them is a usage error, not a refusal stored under the file's command.
 */
export function drainLimitFrom(given: string | undefined): Result<number | undefined, UsageError> {
  if (given === undefined) return ok(undefined);
  const parts = /^(?:(\d{1,5})d)?(?:(\d{1,5})h)?(?:(\d{1,7})m)?$/.exec(given);
  if (parts === null || given === "") return usage(DRAIN_WITHIN_USAGE);
  const [, days, hours, minutes] = parts;
  const limit =
    Number(days ?? 0) * DRAIN_UNITS.d + Number(hours ?? 0) * DRAIN_UNITS.h + Number(minutes ?? 0) * DRAIN_UNITS.m;
  return limit < DRAIN_LIMIT_MIN || limit > DRAIN_LIMIT_MAX ? usage(DRAIN_WITHIN_USAGE) : ok(limit);
}

/** A drain limit as `--drain-within` takes it, in the largest units that write it whole. */
export function drainWithinText(limit: number): string {
  const days = Math.floor(limit / DRAIN_UNITS.d);
  const hours = Math.floor((limit % DRAIN_UNITS.d) / DRAIN_UNITS.h);
  const minutes = Math.floor((limit % DRAIN_UNITS.h) / DRAIN_UNITS.m);
  return `${days === 0 ? "" : `${days}d`}${hours === 0 ? "" : `${hours}h`}${minutes === 0 ? "" : `${minutes}m`}`;
}

/**
 * The plan's hash an apply names, as plan printed it: 64 lowercase hex
 * digits, checked here so a hash cut short in a paste is a usage error, not a
 * stored refusal.
 */
function planHashFrom(given: string | undefined): Result<string | undefined, UsageError> {
  if (given === undefined) return ok(undefined);
  return /^[0-9a-f]{64}$/.test(given)
    ? ok(given)
    : usage("--plan-hash is the hash plan printed for this file, 64 lowercase hex digits.");
}

function baseVersionFrom(given: string | undefined): Result<number, UsageError> {
  if (given === undefined) return ok(0);
  const version = /^\d{1,15}$/.test(given) ? Number(given) : undefined;
  return version === undefined
    ? usage("--base-version is the version the apply replaces, a whole number: 0 for a first apply.")
    : ok(version);
}

/** The document a topology file holds, as plain JSON, and the topology it names; plan reads it as apply does. */
export async function topologyDocumentFrom(
  path: string,
): Promise<Result<{ readonly json: unknown; readonly topology: TopologyName }, UsageError>> {
  // The path is never repeated: it was given as an argument.
  const bytes = await readAtMost(path, TOPOLOGY_FILE_MAX_BYTES);
  if (bytes.kind === "unreadable") return usage(`The topology file cannot be read (${bytes.code}).`);
  if (bytes.kind === "too_large") {
    return usage(`The topology file is larger than ${TOPOLOGY_FILE_MAX_BYTES} bytes, more than the server takes.`);
  }
  const text = utf8Text(bytes.bytes);
  if (text === undefined) return usage("The topology file is not UTF-8 text.");
  // Loaded here, not at the top, so every other command starts without it.
  const { isAlias, isNode, parseDocument, visit } = await import("yaml");
  // YAML 1.2 reads JSON as well, so one reader serves both. A warning, such
  // as a tag the reader does not know, is refused like an error: what the
  // file meant is then unclear, and the reader would print it otherwise.
  const parsed = parseDocument(text);
  const fault = parsed.errors[0] ?? parsed.warnings[0];
  if (fault !== undefined) {
    const at = fault.linePos?.[0];
    const where = at === undefined ? "" : ` at line ${at.line}, column ${at.col}`;
    return usage(`The topology file is not YAML or JSON (${fault.code}${where}).`);
  }
  // An alias with no anchor before it reads as no error, and fails only as
  // the value is built, with the same kind of error as the alias bound.
  if (hasUnresolvedAlias(parsed, { isAlias, isNode, visit }))
    return usage("The topology file uses an alias with no anchor before it.");
  let value: unknown;
  try {
    value = parsed.toJS({ maxAliasCount: YAML_ALIAS_APPEARANCES_MAX });
  } catch (error) {
    // The reader's own guard against an alias bomb is a plain ReferenceError.
    if (error instanceof ReferenceError) {
      return usage(
        `The topology file repeats an anchored value more than ${YAML_ALIAS_APPEARANCES_MAX} times through aliases.`,
      );
    }
    throw error;
  }
  // YAML can hold what JSON cannot (an infinity, binary, a value that holds
  // itself), which would change or vanish on the way to the server.
  const plain = parsePlainJson(value);
  if (!plain.ok) {
    return usage(`The topology file holds ${plain.error.reason} at ${plain.error.path}, which JSON cannot carry.`);
  }
  const named = topologyOf(plain.value);
  if (named === undefined) {
    return usage("The topology file must name its topology at the top, as `topology: <name>`, a name the core takes.");
  }
  return ok({ json: plain.value, topology: named });
}

function hasUnresolvedAlias(
  document: Document,
  reader: Pick<typeof import("yaml"), "isAlias" | "isNode" | "visit">,
): boolean {
  const { isAlias, isNode, visit } = reader;
  const anchors = new Set<string>();
  let unresolved = false;
  // Nodes are visited in the document's order, a collection before what it holds.
  visit(document, (_key, node) => {
    if (isAlias(node) && !anchors.has(node.source)) unresolved = true;
    else if (isNode(node) && node.anchor !== undefined) anchors.add(node.anchor);
  });
  return unresolved;
}

function topologyOf(document: unknown): TopologyName | undefined {
  // A list has no own `topology`: plain JSON allows a list no property of its own.
  if (typeof document !== "object" || document === null) return undefined;
  const named: unknown = Object.hasOwn(document, "topology") ? Reflect.get(document, "topology") : undefined;
  if (typeof named !== "string") return undefined;
  const name = topologyName(named);
  return name.ok ? name.value : undefined;
}

type Read =
  | { readonly kind: "read"; readonly bytes: Uint8Array }
  | { readonly kind: "too_large" }
  | { readonly kind: "unreadable"; readonly code: string };

/** Reads a file up to `max` bytes, and one more to tell a file of `max` from a larger one, which is not read further. */
async function readAtMost(path: string, max: number): Promise<Read> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "r");
  } catch (error) {
    return { kind: "unreadable", code: errorCode(error) };
  }
  try {
    const buffer = new Uint8Array(max + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, null);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return filled > max ? { kind: "too_large" } : { kind: "read", bytes: buffer.subarray(0, filled) };
  } catch (error) {
    return { kind: "unreadable", code: errorCode(error) };
  } finally {
    await handle.close();
  }
}

// The version, then a line per position: its id, which issue-code takes, and
// its key; then the keys terminated, and the mail still to go back, when there
// are any. A server from before #259 gives neither, and terminates none.
// Given --terminate-removed, an apply that terminated nothing says so, since
// the option named every key removed and none had a session to cut off.
function describe(
  applied: AppliedTopologyAnswer,
  {
    cli,
    ran,
    terminate,
    drainLimit,
  }: {
    readonly cli: string;
    readonly ran: "fresh" | "same_again";
    readonly terminate: Termination | undefined;
    readonly drainLimit: number | undefined;
  },
): string {
  const terminated = applied.terminated ?? [];
  const unreturned = applied.unreturned ?? 0;
  return [
    `Applied topology ${visibleLine(applied.topology)} at version ${applied.version}.`,
    ...applied.positions.map((position) => `${visibleLine(position.id)} ${visibleLine(position.key)}`),
    ...(terminated.length === 0
      ? terminate === "removed" && applied.terminated !== undefined
        ? ["Terminated: none, as no key the file removes had a session bound."]
        : []
      : [
          `Terminated: ${terminated.map(visibleLine).join(", ")}. The server no longer takes a call from ${terminated.length === 1 ? "its session" : "their sessions"}, but nothing stops ${terminated.length === 1 ? "that session's process" : "those sessions' processes"}: stop ${terminated.length === 1 ? "it" : "them"} where ${terminated.length === 1 ? "it runs" : "they run"}.`,
        ]),
    // The server refuses a limit with nothing to drain, so an apply that took one drained at least one key.
    ...(drainLimit === undefined
      ? []
      : [
          `Each session left to drain has ${drainWithinText(drainLimit)} from this apply to hand over: once that has passed, its drain expires, it is cut off and the mail it has not collected goes back to its senders. ${cli} positions --as-person shows when each drain ends.`,
        ]),
    ...(unreturned === 0
      ? []
      : [
          `${unreturned === 1 ? "1 delivery" : `${unreturned} deliveries`} at the positions retired ${unreturned === 1 ? "is" : "are"} still to go back to ${unreturned === 1 ? "its sender" : "their senders"}: ${
            ran === "same_again"
              ? "run this same apply again, which applies nothing more and sends them back."
              : `an apply run with --fresh cannot be run again as a retry, so run ${cli} end-drain on each position retired, which sends its mail back.`
          }`,
        ]),
    "",
  ].join("\n");
}
