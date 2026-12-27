import { z } from "zod";
import { clearDue, dueAt, markDue, postponeDue } from "../due/due.ts";
import { type CommandId, commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { type LastHeard, lastHeardFrom } from "../last-heard/last-heard.ts";
import { storedPositionId } from "../message-party/message-party.ts";
import { load } from "../model/model.ts";
import { type AnswerWake, type ExpireWake, Position, type RequestWake } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import {
  WAKE_ANSWER_WAIT,
  type WakeMethod,
  type WakeRequestId,
  type WakeTarget,
  wakeRequestId,
} from "../providers/providers.ts";
import { err } from "../result/result.ts";
import { addDuration, type Instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Asking for a wake (#14, step 3). A lapse recorded with no session present
// marks its position `wake`, due at once. The alarm's run of that mark asks
// the host which methods it offers for the position, outside any
// transaction, and records `WakeRequested` for the first, taking the mark
// away and marking `wake_answer` in the same transaction; only then does it
// call the provider, and it records the answer as `WakeAccepted` or
// `WakeRejected`, taking `wake_answer` away. A run cut off between the
// request and the call has no mark left that would call the provider again:
// its `wake_answer` falls due `WAKE_ANSWER_WAIT` after the request and
// records `WakeExpired`. There is no retry in this step.

/** Why a wake's request, answer or expiry is refused, as the position's decision gives it. */
type WakeRefusal =
  | { readonly code: "position_unknown" }
  | { readonly code: "position_session_not_bound" }
  | { readonly code: "position_retired" }
  | { readonly code: "position_draining" }
  | { readonly code: "position_not_lapsed" }
  | { readonly code: "position_present" }
  | { readonly code: "position_asked" }
  | { readonly code: "wake_requested" }
  | { readonly code: "wake_request_unknown" }
  | { readonly code: "wake_answered" }
  | { readonly code: "wake_expired" }
  | { readonly code: "wake_answer_waiting" };

type StoredWakeRefusal = WakeRefusal & { readonly position: PositionId };

const WAKE_REFUSALS: { readonly [Code in WakeRefusal["code"]]: Code } = {
  position_unknown: "position_unknown",
  position_session_not_bound: "position_session_not_bound",
  position_retired: "position_retired",
  position_draining: "position_draining",
  position_not_lapsed: "position_not_lapsed",
  position_present: "position_present",
  position_asked: "position_asked",
  wake_requested: "wake_requested",
  wake_request_unknown: "wake_request_unknown",
  wake_answered: "wake_answered",
  wake_expired: "wake_expired",
  wake_answer_waiting: "wake_answer_waiting",
};

const wakeRefusal: z.ZodType<StoredWakeRefusal> = z.strictObject({
  code: z.enum(WAKE_REFUSALS),
  position: storedPositionId,
});

function refusal(refused: {
  readonly code: string;
  readonly position: PositionId;
  readonly decided: string;
}): StoredWakeRefusal {
  const { code, position, decided } = refused;
  const known = z.enum(WAKE_REFUSALS).safeParse(code);
  if (!known.success) throw new Error(`${decided} was refused as ${code} for ${position}`);
  return { code: known.data, position };
}

const requestWakeHandler: Handler<RequestWake, StoredWakeRefusal> = {
  name: "RequestWake",
  error: wakeRefusal,
  streams: (command) => ({ reads: [Position.stream(command.position)], writes: [Position.stream(command.position)] }),
  // The request and the mark that will expire it are written together, and the `wake` mark goes with them, so no
  // later run asks again for a request that may have been made.
  writeIndexes: async (tx, { command, context }) => {
    await clearDue(tx, { kind: "wake", stream: command.position });
    // An earlier request's mark, left where a clock was set back, gives way to this request's.
    await clearDue(tx, { kind: "wake_answer", stream: command.position });
    await markDue(tx, {
      kind: "wake_answer",
      position: command.position,
      at: addDuration(context.now, WAKE_ANSWER_WAIT),
    });
  },
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const decided = model.requestWake(command, context);
    return decided.ok
      ? decided
      : err(refusal({ code: decided.error.code, position: command.position, decided: "A wake's request" }));
  },
};

const answerWakeHandler: Handler<AnswerWake, StoredWakeRefusal> = {
  name: "AnswerWake",
  error: wakeRefusal,
  streams: (command) => ({ reads: [Position.stream(command.position)], writes: [Position.stream(command.position)] }),
  writeIndexes: async (tx, { command }) => {
    await clearDue(tx, { kind: "wake_answer", stream: command.position });
  },
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const decided = model.answerWake(command, context);
    return decided.ok
      ? decided
      : err(refusal({ code: decided.error.code, position: command.position, decided: "A wake's answer" }));
  },
};

const expireWakeHandler: Handler<ExpireWake, StoredWakeRefusal> = {
  name: "ExpireWake",
  error: wakeRefusal,
  streams: (command) => ({ reads: [Position.stream(command.position)], writes: [Position.stream(command.position)] }),
  writeIndexes: async (tx, { command }) => {
    await clearDue(tx, { kind: "wake_answer", stream: command.position });
  },
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const decided = model.expireWake(command, context);
    return decided.ok
      ? decided
      : err(refusal({ code: decided.error.code, position: command.position, decided: "A wake's expiry" }));
  },
};

/**
 * What one run of a `wake` mark did: asked for a wake and recorded its
 * answer; left the mark where it was, as the run's wait was spent before
 * its call was begun; or asked for none.
 */
export type WakeRun =
  | { readonly kind: "requested"; readonly request: WakeRequestId; readonly method: WakeMethod }
  | { readonly kind: "put_off" }
  | { readonly kind: "none" };

/**
 * The one wait an alarm's run gives the providers' calls: a signal asked for
 * from `Providers.within` at the run's first call and shared by every wake
 * the run asks for, so however many wakes hang, the run waits at most
 * {@link WAKE_ANSWER_WAIT} for them all, and, while the wakes due fit in one
 * page of the alarm's, a drain or a return due after them waits no longer
 * than that. Past a page, wakes put off keep the earliest places, so work
 * due after them waits one wait for each wake that hangs, until the rest fit.
 * A call begun once the signal has aborted is not made.
 */
export type WakeWait = { readonly signal: () => AbortSignal };

/** A run's {@link WakeWait}, which asks the host for its signal once, at its first use. */
export function wakeWait(host: Pick<Host, "providers">): WakeWait {
  let asked: AbortSignal | undefined;
  return {
    signal: () => {
      asked ??= host.providers.within(WAKE_ANSWER_WAIT);
      return asked;
    },
  };
}

/**
 * Run `position`'s `wake` mark, as the alarm finds it due. A read in a
 * transaction of its own judges, as `Position.wakeJudgement` does, whether a
 * wake is to be asked for: a lapse that still stands, recorded with no
 * session present, of a position that does not drain, with no wake asked for
 * it, and no session heard from since; or put off, where a session was
 * heard from within the presence window and has not asked; where neither,
 * the mark goes. Otherwise the host is asked which methods it offers,
 * outside any transaction; none, as with `noProviders`, takes the mark away
 * and records nothing, put off or not, so a host with no method spends one
 * alarm call for each lapse. A wake put off moves its mark to the window's
 * end, to be judged again then. The contact is read again after the offers,
 * which may take long, and judged afresh; the request for the first method
 * is a command of its own, which takes the mark away and marks
 * `wake_answer` in its transaction. Then the provider is called, outside any
 * transaction, and its answer recorded, which takes `wake_answer` away. A
 * session heard from after the second read may still be woken, which
 * nothing before the call can help.
 *
 * Both calls wait only as long as the run's `wait` lasts. Once it is spent,
 * neither is begun, so no request goes out that nobody waits for: before
 * the request is recorded, the mark is left where it is, due already and
 * before the marks of calls that hung, so a wake behind providers that hang
 * is asked for at a later run ahead of them; once it is recorded, the call
 * throws, and the request expires at its `wake_answer` mark. A call that
 * throws or is not settled in time is not made again: the error is thrown,
 * for the alarm to pass over and the host to log. Offers
 * that fail leave the `wake` mark, which the alarm moves on past the wait
 * (`runDue`); a request that fails expires at its `wake_answer` mark. An
 * answer that comes after the wait is not kept: nothing is left waiting for
 * it once the run ends, so the request is recorded as expired.
 */
export async function askWake(
  host: Pick<Host, "storage" | "providers">,
  call: { readonly position: PositionId; readonly context: CallContext; readonly wait: WakeWait },
): Promise<WakeRun> {
  const { position, context, wait } = call;
  const judged = await judgeWake(host, call);
  if (judged === undefined) return { kind: "none" };
  if (wait.signal().aborted) return putOff();
  const [method] = await bounded(wait, { work: () => host.providers.offers(judged.target), what: "offers" });
  if (method === undefined) {
    await host.storage.transaction((tx) => clearDue(tx, { kind: "wake", stream: position }));
    return { kind: "none" };
  }
  // Put off only once the host is known to offer a method, so a host with none takes the mark away whoever was heard.
  if (judged.kind === "wait") return moveWake(host, { ...call, until: judged.until });
  const again = await judgeWake(host, call);
  if (again === undefined) return { kind: "none" };
  if (again.kind === "wait") return moveWake(host, { ...call, until: again.until });
  if (wait.signal().aborted) return putOff();
  const { target, seen } = again;
  const request = newRequestId(context);
  const handled = await handle(host.storage, {
    handler: requestWakeHandler,
    command: { position, request, method, ...seen, commandId: newCommandId(context) },
    context,
  });
  if (!handled.ok) {
    await host.storage.transaction((tx) => clearDue(tx, { kind: "wake", stream: position }));
    return { kind: "none" };
  }
  const answer = await bounded(wait, {
    work: () => host.providers.request({ ...target, request, method }),
    what: "request",
  });
  const answered = await handle(host.storage, {
    handler: answerWakeHandler,
    command: { position, request, answer, commandId: newCommandId(context) },
    context,
  });
  // Only this run asked, so its answer is the first; a refusal is a fault, and the answer it carries is logged.
  if (!answered.ok) {
    throw new Error(`The answer to wake request ${request} was refused as ${answered.error.code}`, { cause: answer });
  }
  return { kind: "requested", request, method };
}

// Whether a wake is to be asked for the position now, or put off to when its
// session was last heard from a presence window ago, read in a transaction
// of its own with the contact kept; where neither, the `wake` mark goes.
async function judgeWake(
  host: Pick<Host, "storage">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<
  | { readonly kind: "ask"; readonly target: WakeTarget; readonly seen: { readonly heard?: LastHeard } }
  | { readonly kind: "wait"; readonly target: WakeTarget; readonly until: Instant }
  | undefined
> {
  const { position, context } = call;
  return host.storage.transaction(async (tx) => {
    const { model } = await load(tx, Position, position);
    const heard = await lastHeardFrom(tx, position);
    const seen = heard === undefined ? {} : { heard };
    const judged = model.wakeJudgement({ position, ...seen, now: context.now });
    switch (judged.kind) {
      case "ask":
        return { kind: "ask", target: judged.target, seen };
      case "wait":
        return { kind: "wait", target: judged.target, until: judged.until };
      case "none":
        await clearDue(tx, { kind: "wake", stream: position });
        return undefined;
      default:
        return unreachable(judged);
    }
  });
}

// The host's call, begun only once the run's signal is in hand, or a throw
// once it aborts first. A signal aborted already throws before the call is
// begun, as a listener added then would never be called: a request stored
// as the wait ended would otherwise go to a provider that nobody waits for,
// and one that never answers would hold the run open.
async function bounded<T>(
  wait: WakeWait,
  call: { readonly work: () => Promise<T>; readonly what: string },
): Promise<T> {
  const signal = wait.signal();
  if (signal.aborted) throw new Error(`The run's wait for the providers was spent before their ${call.what}`);
  let stop = (): void => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () =>
      reject(new Error(`The providers' ${call.what} did not settle within the run's wait of ${WAKE_ANSWER_WAIT} ms`));
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([call.work(), aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

// The `wake` mark moved to `until`, when its session's presence ends.
async function moveWake(
  host: Pick<Host, "storage">,
  call: { readonly position: PositionId; readonly context: CallContext; readonly until: Instant },
): Promise<WakeRun> {
  const { position, context, until } = call;
  await host.storage.transaction((tx) => postponeDue(tx, { due: { kind: "wake", position, at: context.now }, until }));
  return { kind: "none" };
}

// The run's wait was spent, by an earlier wake's call or this one's own
// offers, before this wake's next call was begun: its mark is left where it
// is, due already, so it keeps its place before the marks of calls that hung,
// which the alarm moves past the wait. Moved any distance, it would fall
// behind those of hung calls in a later run, and two providers that hang
// would take turns ahead of it for as long as they hang.
function putOff(): WakeRun {
  return { kind: "put_off" };
}

/** What one run of a `wake_answer` mark did: recorded the expiry, moved the mark to `until`, or took it away. */
export type WakeAnswerRun =
  | { readonly kind: "expired" }
  | { readonly kind: "moved"; readonly until: ReturnType<typeof addDuration> }
  | { readonly kind: "cleared" };

/**
 * Run `position`'s `wake_answer` mark, as the alarm finds it due: record
 * that the position's last wake request had no answer, once it has waited
 * {@link WAKE_ANSWER_WAIT}. A request answered or expired already, or no
 * request, takes the mark away; one that has not yet waited moves it to the
 * moment it will have, as for a mark that came early.
 */
export async function expireWakeAnswer(
  host: Pick<Host, "storage" | "wake">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<WakeAnswerRun> {
  const { position, context } = call;
  const wake = await host.storage.transaction(async (tx) => {
    const { model } = await load(tx, Position, position);
    const held = model.state.status === "absent" || model.state.status === "created" ? undefined : model.state.wake;
    if (held === undefined || held.answer !== undefined || held.expiredAt !== undefined) {
      await clearDue(tx, { kind: "wake_answer", stream: position });
      return undefined;
    }
    return held;
  });
  if (wake === undefined) return { kind: "cleared" };
  const handled = await handle(host.storage, {
    handler: expireWakeHandler,
    command: { position, request: wake.request, commandId: newCommandId(context) },
    context,
  });
  if (handled.ok) return { kind: "expired" };
  if (handled.error.code === "wake_answer_waiting") {
    const until = addDuration(wake.requestedAt, WAKE_ANSWER_WAIT);
    const moved = until > context.now ? until : addDuration(context.now, WAKE_ANSWER_WAIT);
    await host.storage.transaction(async (tx) => {
      if ((await dueAt(tx, { kind: "wake_answer", stream: position })) === undefined) return;
      await postponeDue(tx, { due: { kind: "wake_answer", position, at: context.now }, until: moved });
    });
    await host.wake.callAt(moved);
    return { kind: "moved", until: moved };
  }
  await host.storage.transaction((tx) => clearDue(tx, { kind: "wake_answer", stream: position }));
  return { kind: "cleared" };
}

function newCommandId(context: CallContext): CommandId {
  const made = commandId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}

function newRequestId(context: CallContext): WakeRequestId {
  const made = wakeRequestId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}
