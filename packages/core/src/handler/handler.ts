import { z } from "zod";
import type { CommandId, NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import { appendEvents, readLog } from "../event-store/event-store.ts";
import type { PageHost } from "../host/host.ts";
import type { JsonObject } from "../json/json.ts";
import { type EventBody, type Loaded, load, type ModelClass, parseEvent } from "../model/model.ts";
import { silentPageHints } from "../page-hints/page-hints.ts";
import { projectEvents } from "../projection/projection.ts";
import { PROJECTORS } from "../projectors/projectors.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import type { CallContext } from "./call-context.ts";
import { type CommandOutcome, type RecordedOutcome, readOutcome, recordOutcome } from "./command-outcome.ts";
import { PageChanges } from "./page-changes.ts";

/** What every command carries: the id that makes handling it twice change nothing. */
export type Command = { readonly commandId: CommandId };

/** The streams a handler reads and the streams it appends to, for one command. */
export type DeclaredStreams = { readonly reads: readonly StreamRef[]; readonly writes: readonly StreamRef[] };

/** What a decision may do with a write-side index: read it. */
export type IndexReader = Pick<StorageTransaction, "query">;

/**
 * How a handler loads a model, only from a stream it declared it reads, and
 * reads a write-side index of the domain in the command's own transaction,
 * so that two commands at once cannot both pass a check the index decides,
 * as two sends at once could both pass a limit on sending if the counts were
 * read before `handle` (#381, part 3). It is given only `query`, so a
 * decision cannot write through it: a refusal commits its outcome in the
 * same transaction, and would keep a row written beside it, which only the
 * handler's `writeRefusalIndexes` may write. That it reads an index, never a
 * query model, which a decision never reads, is a rule for review.
 */
export interface ModelLoader {
  load<M, Body extends EventBody>(model: ModelClass<M, Body>, id: string): Promise<Loaded<M>>;
  readIndex<T>(read: (tx: IndexReader) => Promise<T>): Promise<T>;
}

/**
 * One kind of command, handled as load, decide, append. A handler is thin:
 * `decide` loads the models it needs through the loader and asks one of them
 * to decide. The rules live in the model.
 *
 * A domain error must be plain JSON, since it is stored as the command's
 * outcome; `error` parses it back when the command is retried.
 */
export interface Handler<C extends Command, E extends DomainError & JsonObject> {
  /** Stored with the command's outcome, so a command id reused for another command is caught. */
  readonly name: string;
  readonly error: z.ZodType<E>;
  /** Bind new outcomes, refusals included. Compute before opening the transaction. */
  readonly request?: {
    fingerprint(command: C): Promise<string>;
    changed(command: C): E;
  };
  /** Initial reads and all writes, declared before anything is loaded. */
  streams(command: C): DeclaredStreams;
  /**
   * Once on a fresh command only, derive a second set of reads from the
   * initial reads and write-side indexes. A team send needs the positions
   * open in this transaction. No extra stream is readable during discovery.
   */
  expandReads?(models: ModelLoader, command: C): Promise<readonly StreamRef[]>;
  decide(
    models: ModelLoader,
    command: C,
    context: CallContext,
    expanded: readonly StreamRef[],
  ): Promise<Result<readonly NewEvent[], E>>;
  /** Run on the events this handler's decision appends, in the same transaction. None when absent. */
  readonly policies?: readonly Policy[];
  /**
   * Writes what the command carries that is kept outside the log, such as a
   * message's body, to its own tables. `handle` calls it in the command's
   * transaction once the decision has succeeded and its events and its
   * policies' events are appended, before the outcome is stored. It is never
   * called for a refusal, nor on a retry, which replays the stored outcome,
   * so content is written once or not at all; a throw rolls back the whole
   * command. The decision stays pure: it checks the content and records what
   * the log keeps of it, and this writes it. None when absent.
   */
  storeContent?(tx: StorageTransaction, command: C, context: CallContext): Promise<void>;
  /**
   * Writes the rows of the core's write-side tables that the command's success
   * makes, such as the mark that its work falls due (`due`), in the command's
   * transaction, after its events are projected and before its content is
   * stored. Called only when the decision succeeded, and never on a retry,
   * which replays the stored outcome, so a row is written once or not at all;
   * a throw rolls back the whole command. It is given the events the command
   * appended, the decision's and its policies', so a row can follow from a
   * fact one of them records, as a drain's limit does. None when absent.
   */
  writeIndexes?(
    tx: StorageTransaction,
    written: { readonly command: C; readonly context: CallContext; readonly events: readonly StoredEvent[] },
  ): Promise<void>;
  /**
   * Writes the rows of the core's write-side tables that a refusal makes, in
   * the command's transaction, before its outcome is stored: a refusal
   * appends no event, so a row that must follow from one, such as the mark
   * that a limit on sending was first reached in a day (#381, step 2), is
   * written here or nowhere. Called only for a refusal the decision returned,
   * never on a retry, which replays the stored outcome, so a row is written
   * once or not at all; a throw rolls back the whole command, refusal and
   * all. Such a table holds no fact of the log, since the refusal is not in
   * it, so no rebuild makes its rows again (27 Dec 2026). None when absent.
   */
  writeRefusalIndexes?(
    tx: StorageTransaction,
    refused: { readonly command: C; readonly context: CallContext; readonly error: E },
  ): Promise<void>;
  /**
   * Judges again, on a retry, the role a person's command needs, which may
   * have been taken away since the command was first handled (#408). `handle`
   * calls it with the retried command before giving back a stored outcome,
   * loading only the streams the command declares, and gives back its refusal
   * instead, stored nowhere, so the outcome waits for a retry by one who holds
   * the role again. It refuses as the decision refuses a new command of one
   * who lacks the role. A first call never runs it, since the decision judges
   * the same. Every handler a person's route runs has one, as the test over
   * the person's routes in `http-operations` asks; a session's retries are
   * judged by its token, so a session's command passes.
   *
   * It is given the events the first command appended, none for a refusal,
   * and throws when they are of another topology than the retry names, since
   * the role it judges is the retry's: a command id reused for another
   * command is a bug in the caller, as the operations' own checks of a
   * retry's issuer say. An enrolment code's or a role invite's handler cannot
   * read the topology the first was issued in from the streams the retry
   * names, so its operation judges that once the stored outcome is read,
   * giving the first back while the person owns that topology too, and
   * refusing as a new command there would be once they do not. A handler needs no such check where no such retry
   * can be given back more than a new command: the drain's end keeps the
   * topology in its command id's scope, so a retry naming another is a new
   * command, and an ack's delivery names no topology, so a person's ack
   * naming another is judged there as a new ack would be.
   */
  judgeRetry?(models: ModelLoader, command: C, earlier: readonly StoredEvent[]): Promise<Result<void, E>>;
}

/**
 * What one model's event leads to on other streams: commands that another
 * model decides for itself, in the transaction of the command whose decision
 * appended the event.
 *
 * `handle` passes a policy each event the handler's decision appended whose
 * stream is of the source model's kind, read through that model's schema, in
 * the order appended. For each, the policy declares the streams it reads and
 * writes, then loads models and asks them to decide, as a handler does, and
 * under the same checks. A policy that does nothing about an event declares
 * no streams and decides no events.
 *
 * Its events carry the causing command's id, are appended after the
 * decision's own events, and are part of that command's outcome, so a retry
 * returns them and runs no policy again. They are not passed to policies in
 * turn.
 *
 * A refusal is a bug, not an outcome: the event has been decided, so a model
 * that refuses what follows from it disagrees with the model that decided it.
 * `handle` throws, and the whole command rolls back.
 */
export interface Policy<Body extends EventBody = EventBody> {
  /** Named in what `handle` throws. */
  readonly name: string;
  /** The model whose events it reacts to. */
  readonly source: ModelClass<unknown, Body>;
  /** Declared for one event, before anything is loaded. */
  streams(event: StoredEvent & Body): DeclaredStreams;
  decide(
    models: ModelLoader,
    event: StoredEvent & Body,
    context: CallContext,
  ): Promise<Result<readonly NewEvent[], DomainError>>;
}

/**
 * Handles one command in one storage transaction: loads, decides, appends the
 * events and stores the outcome against the command id.
 *
 * - A domain error appends nothing. It is stored and returned, after the
 *   handler's `writeRefusalIndexes`, if it has one, writes in the same
 *   transaction what the refusal makes; a throw there rolls the refusal back.
 * - A throw anywhere rolls the whole transaction back: no event and no
 *   outcome is kept, so the command can be sent again.
 * - A command id that already has an outcome appends nothing, and returns
 *   that outcome after checking any request binding and retry authority. The decision
 *   does not run again, even if it would now decide differently.
 *
 * Events are appended in the order the decision returned them, each to the
 * stream it names, at the version the stream was loaded at. The handler's
 * policies then run on them, and their events are appended after: see
 * {@link Policy}. Every query model's projector is then passed the events of
 * its stream kind, the decision's and the policies' alike, in log order: see
 * `Projector`. Then the handler writes its write-side rows and stores the
 * command's content, if it has any: see {@link Handler.writeIndexes} and
 * {@link Handler.storeContent}.
 *
 * Pass the host for commands that affect pages. A fresh commit can then
 * hint each reader once per kind. Passing storage alone leaves pages silent.
 *
 * Throws, as bugs in the handler or a policy: a load of a stream not declared
 * as read, an event for a stream not declared as written or not loaded, an
 * event that does not carry the command's id, a policy's refusal, and a
 * command id already used by a command of another name.
 */
export async function handle<C extends Command, E extends DomainError & JsonObject>(
  source: Storage | PageHost,
  call: { readonly handler: Handler<C, E>; readonly command: C; readonly context: CallContext },
): Promise<Result<readonly StoredEvent[], E>> {
  const { handler, command, context } = call;
  const fingerprint = handler.request ? await handler.request.fingerprint(command) : undefined;
  const storage = "transaction" in source ? source : source.storage;
  const hints = "transaction" in source ? undefined : source.pageHints;
  let changes: PageChanges | undefined;
  const outcome = await storage.transaction(async (tx) => {
    changes = undefined;
    const earlier = await readOutcome(tx, command.commandId);
    if (earlier !== undefined) {
      // Old outcomes lack the request. Preserve their original replay checks.
      if (
        earlier.commandName === handler.name &&
        handler.request &&
        earlier.fingerprint !== undefined &&
        earlier.fingerprint !== fingerprint
      ) {
        return err(parseError(handler, handler.request.changed(command), "returned"));
      }
      return replay(tx, { handler, command, earlier });
    }

    if (hints && hints !== silentPageHints) {
      // A failed optional optimization cannot refuse a command.
      let track = true;
      try {
        track = hints.listening?.() !== false;
      } catch {
        // Keep tracking when the host cannot check.
      }
      if (track) changes = new PageChanges();
    }
    const declared = handler.streams(command);
    const expanded = handler.expandReads
      ? await handler.expandReads(new StreamAccess(tx, handler.name, declared), command)
      : [];
    const streams = new StreamAccess(
      tx,
      handler.name,
      {
        reads: [...declared.reads, ...expanded],
        writes: declared.writes,
      },
      changes,
    );
    const decided = await handler.decide(streams, command, context, expanded);
    // The error is parsed as a retry will parse it, so what is stored and
    // returned now is what a retry returns, and an error a retry could not
    // read is never stored.
    const result = decided.ok
      ? ok(await appendAndFollow(tx, { handler, command, context, streams, events: decided.value }))
      : err(parseError(handler, decided.error, "returned"));
    if (result.ok) {
      await projectEvents(tx, { projectors: PROJECTORS, events: result.value });
      await handler.writeIndexes?.(tx, { command, context, events: result.value });
      await handler.storeContent?.(tx, command, context);
      if (result.value.length) await tx.commandEvents?.(result.value);
    } else {
      await handler.writeRefusalIndexes?.(tx, { command, context, error: result.error });
    }
    await recordOutcome(tx, {
      commandId: command.commandId,
      commandName: handler.name,
      ...(fingerprint === undefined ? {} : { fingerprint }),
      outcome: result.ok ? rangeOf(result.value) : { kind: "error", error: result.error },
      recordedAt: context.now,
    });
    return result;
  });
  if (changes && hints && outcome.ok) {
    try {
      await changes.committed(storage, hints, outcome.value);
    } catch {
      // The command has committed. A lost hint cannot change its outcome.
    }
  }
  return outcome;
}

/** Appends a decision's events, then runs the handler's policies on them and appends theirs. */
async function appendAndFollow<C extends Command, E extends DomainError & JsonObject>(
  tx: StorageTransaction,
  decided: {
    readonly handler: Handler<C, E>;
    readonly command: C;
    readonly context: CallContext;
    readonly streams: StreamAccess;
    readonly events: readonly NewEvent[];
  },
): Promise<readonly StoredEvent[]> {
  const { handler, command, context } = decided;
  const appended = await decided.streams.append(decided.events, { command, context });
  const followed: StoredEvent[] = [];
  for (const event of appended) {
    for (const policy of handler.policies ?? []) {
      followed.push(...(await follow(tx, { policy, event, command, context })));
    }
  }
  return [...appended, ...followed];
}

/** One policy on one event: nothing for an event of another model, else what the policy decides, appended. */
async function follow(
  tx: StorageTransaction,
  cause: {
    readonly policy: Policy;
    readonly event: StoredEvent;
    readonly command: Command;
    readonly context: CallContext;
  },
): Promise<readonly StoredEvent[]> {
  const { policy, command, context } = cause;
  if (cause.event.stream.kind !== policy.source.streamKind) return [];
  const event = parseEvent(policy.source, cause.event);
  const streams = new StreamAccess(tx, `Policy ${policy.name}`, policy.streams(event));
  const decided = await policy.decide(streams, event, context);
  if (!decided.ok) {
    throw new Error(
      `Policy ${policy.name} was refused ${decided.error.code} on ${event.type} in ${describe(event.stream)}`,
    );
  }
  return streams.append(decided.value, { command, context });
}

/**
 * A handler's access to storage for one command: loads and appends, only to
 * the streams it declared, inside one transaction.
 */
class StreamAccess implements ModelLoader {
  readonly #tx: StorageTransaction;
  readonly #handler: string;
  readonly #declared: DeclaredStreams;
  readonly #changes: PageChanges | undefined;
  // The version each stream was loaded at, advanced as events are appended.
  readonly #versions = new Map<string, number>();

  constructor(tx: StorageTransaction, handler: string, declared: DeclaredStreams, changes?: PageChanges) {
    this.#changes = changes;
    this.#tx = tx;
    this.#handler = handler;
    this.#declared = declared;
  }

  async load<M, Body extends EventBody>(model: ModelClass<M, Body>, id: string): Promise<Loaded<M>> {
    const stream: StreamRef = { kind: model.streamKind, id };
    if (!this.#declared.reads.some((read) => sameStream(read, stream))) {
      throw new Error(`${this.#handler} loaded ${describe(stream)}, a stream it did not declare it reads`);
    }
    const loaded = await load(this.#tx, model, id);
    this.#versions.set(key(stream), loaded.version);
    this.#changes?.loaded(id, loaded.model);
    return loaded;
  }

  readIndex<T>(read: (tx: IndexReader) => Promise<T>): Promise<T> {
    return read(this.#tx);
  }

  /** Appends events in the order given, one run of consecutive events for one stream at a time. */
  async append(
    events: readonly NewEvent[],
    cause: { readonly command: Command; readonly context: CallContext },
  ): Promise<readonly StoredEvent[]> {
    const { commandId } = cause.command;
    const stored: StoredEvent[] = [];
    for (const run of runsByStream(events)) {
      const { stream } = run;
      if (!this.#declared.writes.some((write) => sameStream(write, stream))) {
        throw new Error(`${this.#handler} appended to ${describe(stream)}, a stream it did not declare it writes`);
      }
      const version = this.#versions.get(key(stream));
      if (version === undefined) throw new Error(`${this.#handler} appended to ${describe(stream)} without loading it`);
      const stranger = run.events.find((event) => event.commandId !== commandId);
      if (stranger !== undefined) {
        throw new Error(
          `${this.#handler} returned ${stranger.type} for command ${stranger.commandId}, not ${commandId}`,
        );
      }
      const appended = await appendEvents(this.#tx, {
        stream,
        expectedVersion: version,
        recordedAt: cause.context.now,
        events: run.events,
      });
      // Within one transaction nothing else writes the stream between the load
      // and the append, so a conflict here is a bug in this class.
      if (!appended.ok) throw new Error(`${this.#handler}: ${appended.error.code} on ${describe(stream)}`);
      this.#versions.set(key(stream), version + appended.value.length);
      stored.push(...appended.value);
    }
    return stored;
  }
}

async function replay<C extends Command, E extends DomainError & JsonObject>(
  tx: StorageTransaction,
  retry: { readonly handler: Handler<C, E>; readonly command: C; readonly earlier: RecordedOutcome },
): Promise<Result<readonly StoredEvent[], E>> {
  const { handler, command, earlier } = retry;
  if (earlier.commandName !== handler.name) {
    throw new Error(
      `Command id ${command.commandId} was used for ${earlier.commandName} and again for ${handler.name}`,
    );
  }
  const { outcome } = earlier;
  const events =
    outcome.kind === "events"
      ? await readLog(tx, { after: outcome.first - 1, limit: outcome.last - outcome.first + 1 })
      : [];
  if (handler.judgeRetry !== undefined) {
    const access = new StreamAccess(tx, handler.name, handler.streams(command));
    const judged = await handler.judgeRetry(access, command, events);
    if (!judged.ok) return err(parseError(handler, judged.error, "returned"));
  }
  switch (outcome.kind) {
    case "events":
    case "no_events":
      return ok(events);
    case "error":
      return err(parseError(handler, outcome.error, "stored"));
    default:
      return unreachable(outcome);
  }
}

/**
 * A domain error through the handler's own schema. Throws when it does not
 * parse: a returned error that does not is a bug in the handler, and a stored
 * one means the handler's error type changed incompatibly. Error codes are
 * part of the protocol, so a change to them is a new code, not an edited one.
 */
function parseError<C extends Command, E extends DomainError & JsonObject>(
  handler: Handler<C, E>,
  error: unknown,
  which: "returned" | "stored",
): E {
  const parsed = handler.error.safeParse(error);
  if (!parsed.success) {
    throw new Error(`The ${which} error of ${handler.name} does not parse:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/**
 * Throws when a retry is not the command whose events it is given, `first`
 * being whether the first of them is what the retry would make: of the
 * topology the retry names, where the event says it, since the role a
 * retry's judgement asks for is the one the retry names. No events, as for a
 * refusal, pass, since a refusal gives no one anything the first did not.
 */
export function sameCommandRetried(
  retry: { readonly handler: string; readonly command: Command },
  events: readonly StoredEvent[],
  first: (event: StoredEvent) => boolean,
): void {
  const [event] = events;
  if (event !== undefined && !first(event)) {
    throw new Error(`Command id ${retry.command.commandId} was handled by ${retry.handler} for another command`);
  }
}

// The events of one command are consecutive in the log: see CommandOutcome.
function rangeOf(stored: readonly StoredEvent[]): CommandOutcome {
  const first = stored.at(0);
  const last = stored.at(-1);
  if (first === undefined || last === undefined) return { kind: "no_events" };
  return { kind: "events", first: first.sequence, last: last.sequence };
}

type Run = { readonly stream: StreamRef; readonly events: readonly NewEvent[] };

/** Splits events into runs of consecutive events for one stream, keeping their order. */
function runsByStream(events: readonly NewEvent[]): readonly Run[] {
  const runs: { stream: StreamRef; events: NewEvent[] }[] = [];
  for (const event of events) {
    const current = runs.at(-1);
    if (current !== undefined && sameStream(current.stream, event.stream)) current.events.push(event);
    else runs.push({ stream: event.stream, events: [event] });
  }
  return runs;
}

function sameStream(a: StreamRef, b: StreamRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

// JSON, so no choice of separator can make two streams share a key.
function key(stream: StreamRef): string {
  return JSON.stringify([stream.kind, stream.id]);
}

function describe(stream: StreamRef): string {
  return `${stream.kind}/${stream.id}`;
}
