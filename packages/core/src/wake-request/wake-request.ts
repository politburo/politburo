import { z } from "zod";
import { clearDue, dueAt, markDue, postponeDue } from "../due/due.ts";
import { type CommandId, commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { lastHeardFrom } from "../last-heard/last-heard.ts";
import { storedPositionId } from "../message-party/message-party.ts";
import { load } from "../model/model.ts";
import { type AnswerWake, type ExpireWake, Position, type RequestWake } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { WAKE_ANSWER_WAIT, type WakeMethod, type WakeRequestId, wakeRequestId } from "../providers/providers.ts";
import { err } from "../result/result.ts";
import { addDuration } from "../time/time.ts";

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

function refusal(code: string, position: PositionId, decided: string): StoredWakeRefusal {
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
    await markDue(tx, {
      kind: "wake_answer",
      position: command.position,
      at: addDuration(context.now, WAKE_ANSWER_WAIT),
    });
  },
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const decided = model.requestWake(command, context);
    return decided.ok ? decided : err(refusal(decided.error.code, command.position, "A wake's request"));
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
    return decided.ok ? decided : err(refusal(decided.error.code, command.position, "A wake's answer"));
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
    return decided.ok ? decided : err(refusal(decided.error.code, command.position, "A wake's expiry"));
  },
};

/** What one run of a `wake` mark did: asked for a wake and recorded its answer, or asked for none. */
export type WakeRun =
  | { readonly kind: "requested"; readonly request: WakeRequestId; readonly method: WakeMethod }
  | { readonly kind: "none" };

/**
 * Run `position`'s `wake` mark, as the alarm finds it due. A read in a
 * transaction of its own judges, as `Position.requestWake` does, whether a
 * wake is to be asked for: a lapse that still stands, recorded with no
 * session present, with no wake asked for it. Where none is, the mark goes.
 * Otherwise the host is asked which methods it offers, outside any
 * transaction; none, as with `noProviders`, takes the mark away and records
 * nothing. The request for the first is a command of its own, which takes
 * the mark away and marks `wake_answer` in its transaction, and a refusal,
 * an ask or a binding between the read and the command, takes the mark away
 * too. Then the provider is called, outside any transaction, and its answer
 * recorded, which takes `wake_answer` away. A provider that throws is not
 * called again: the error is thrown, for the alarm to pass over and the host
 * to log, and the request expires at its `wake_answer` mark.
 */
export async function askWake(
  host: Pick<Host, "storage" | "providers">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<WakeRun> {
  const { position, context } = call;
  const now = context.now;
  const read = await host.storage.transaction(async (tx) => {
    const { model } = await load(tx, Position, position);
    const heard = await lastHeardFrom(tx, position);
    const seen = heard === undefined ? {} : { heard };
    const wanted = model.wakeTarget({ position, ...seen, now });
    if (wanted === undefined) await clearDue(tx, { kind: "wake", stream: position });
    return wanted === undefined ? undefined : { target: wanted, seen };
  });
  if (read === undefined) return { kind: "none" };
  const { target, seen } = read;
  const [method] = await host.providers.offers(target);
  if (method === undefined) {
    await host.storage.transaction((tx) => clearDue(tx, { kind: "wake", stream: position }));
    return { kind: "none" };
  }
  const request = newRequestId(context);
  // The request decides again on the contact read with the target: a session
  // heard from after that read is woken all the same, as one heard from just
  // after the request would be.
  const handled = await handle(host.storage, {
    handler: requestWakeHandler,
    command: { position, request, method, ...seen, commandId: newCommandId(context) },
    context,
  });
  if (!handled.ok) {
    await host.storage.transaction((tx) => clearDue(tx, { kind: "wake", stream: position }));
    return { kind: "none" };
  }
  const answer = await host.providers.request({ ...target, request, method });
  await handle(host.storage, {
    handler: answerWakeHandler,
    command: { position, request, answer, commandId: newCommandId(context) },
    context,
  });
  return { kind: "requested", request, method };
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
