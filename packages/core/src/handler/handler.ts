import { z } from "zod";
import type { CommandId, NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import { appendEvents, readLog } from "../event-store/event-store.ts";
import type { JsonObject } from "../json/json.ts";
import { type EventBody, type Loaded, load, type ModelClass } from "../model/model.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import type { CallContext } from "./call-context.ts";
import { type CommandOutcome, type RecordedOutcome, readOutcome, recordOutcome } from "./command-outcome.ts";

/** What every command carries: the id that makes handling it twice change nothing. */
export type Command = { readonly commandId: CommandId };

/** The streams a handler reads and the streams it appends to, for one command. */
export type DeclaredStreams = { readonly reads: readonly StreamRef[]; readonly writes: readonly StreamRef[] };

/** How a handler loads a model: only from a stream it declared it reads. */
export interface ModelLoader {
  load<M, Body extends EventBody>(model: ModelClass<M, Body>, id: string): Promise<Loaded<M>>;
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
  /** Declared before anything is loaded. Loading or appending to any other stream throws. */
  streams(command: C): DeclaredStreams;
  decide(models: ModelLoader, command: C, context: CallContext): Promise<Result<readonly NewEvent[], E>>;
}

/**
 * Handles one command in one storage transaction: loads, decides, appends the
 * events and stores the outcome against the command id.
 *
 * - A domain error appends nothing. It is stored and returned.
 * - A throw anywhere rolls the whole transaction back: no event and no
 *   outcome is kept, so the command can be sent again.
 * - A command id that already has an outcome appends nothing, and returns
 *   that outcome: the same stored events, or the same error. The decision
 *   does not run again, even if it would now decide differently.
 *
 * Events are appended in the order the decision returned them, each to the
 * stream it names, at the version the stream was loaded at.
 *
 * Throws, as bugs in the handler: a load of a stream not declared as read, an
 * event for a stream not declared as written or not loaded, an event that
 * does not carry the command's id, and a command id already used by a command
 * of another name.
 */
export function handle<C extends Command, E extends DomainError & JsonObject>(
  storage: Storage,
  call: { readonly handler: Handler<C, E>; readonly command: C; readonly context: CallContext },
): Promise<Result<readonly StoredEvent[], E>> {
  const { handler, command, context } = call;
  return storage.transaction(async (tx) => {
    const earlier = await readOutcome(tx, command.commandId);
    if (earlier !== undefined) return replay(tx, { handler, command, earlier });

    const streams = new StreamAccess(tx, handler.name, handler.streams(command));
    const decided = await handler.decide(streams, command, context);
    // The error is parsed as a retry will parse it, so what is stored and
    // returned now is what a retry returns, and an error a retry could not
    // read is never stored.
    const result = decided.ok
      ? ok(await streams.append(decided.value, { command, context }))
      : err(parseError(handler, decided.error, "returned"));
    await recordOutcome(tx, {
      commandId: command.commandId,
      commandName: handler.name,
      outcome: result.ok ? rangeOf(result.value) : { kind: "error", error: result.error },
      recordedAt: context.now,
    });
    return result;
  });
}

/**
 * A handler's access to storage for one command: loads and appends, only to
 * the streams it declared, inside one transaction.
 */
class StreamAccess implements ModelLoader {
  readonly #tx: StorageTransaction;
  readonly #handler: string;
  readonly #declared: DeclaredStreams;
  // The version each stream was loaded at, advanced as events are appended.
  readonly #versions = new Map<string, number>();

  constructor(tx: StorageTransaction, handler: string, declared: DeclaredStreams) {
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
    return loaded;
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
  switch (outcome.kind) {
    case "events":
      return ok(await readLog(tx, { after: outcome.first - 1, limit: outcome.last - outcome.first + 1 }));
    case "no_events":
      return ok([]);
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
