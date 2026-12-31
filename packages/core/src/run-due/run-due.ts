import { lapseUnasked } from "../ask-lapse/ask-lapse.ts";
import { expireCollection, returnReplacedSessionMail, returnUncollected } from "../delivery-return/delivery-return.ts";
import { expireDrain } from "../drain-end/drain-end.ts";
import { DUE_PAGE, DUE_RETRY, type Due, type DueKind, earliestDue, postponeDue, readDue } from "../due/due.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import type { Notify } from "../notify/notify.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { WAKE_ANSWER_WAIT } from "../providers/providers.ts";
import { tellLimitsReached } from "../send-limit-told/send-limit-told.ts";
import { tellStandingJoin } from "../standing-invite/tell-standing-join.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { tellLapsed } from "../tell-lapse/tell-lapse.ts";
import { addDuration, type Instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import type { Wake } from "../wake/wake.ts";
import { askWake, expireWakeAnswer, type WakeWait, wakeWait } from "../wake-request/wake-request.ts";
import { readWorkspaceClosed } from "../workspace-closing/workspace-closed-index.ts";

/**
 * The core's one entry for wake: the host calls it when the time it was asked
 * for falls due, as the Durable Object's alarm does once it has spent that
 * time. It reads, in a transaction of its own, at most {@link DUE_PAGE} pieces
 * of work due at the call's time, earliest first, and runs each as its kind
 * says; each run loads its own streams and judges by them, and takes its mark
 * away once done, so a call that comes late or twice changes nothing.
 *
 * When nothing is due it asks only for the earliest mark not yet due, and
 * nothing when the table is empty, so a call that finds nothing ends the
 * chain: asking for a retry on every call would wake the workspace once a
 * retry's time for ever. It must ask for that mark: wake keeps one time, and
 * the time this call spent may be an earlier mark's, which a later mark's ask
 * left as it was. The one exception is a mark of a kind this server does not
 * know, which it passes over and asks for no sooner than a retry on
 * ({@link earliestDue}): once past its time, every call asks for another a
 * retry on, so the server that knows the kind runs it once back (#360). When something is due it first asks to be called a
 * retry's time later ({@link DUE_RETRY}), so a call cut off partway is called
 * again and finds the marks it left; once it has run the page, it asks for the
 * earliest mark left, or at once if its page was full. The retry's call, when
 * the run finished, finds nothing and asks nothing more, but for such a mark.
 *
 * A mark whose work throws is passed over, so it holds back none after it
 * (25 Dec 2026, the owners' ruling on #330): it is given to `passedOver`,
 * with what was thrown, for the host to log, since the core does not log,
 * and then moved a retry's time on (a `wake` mark a retry past the
 * providers' wait, {@link WAKE_ANSWER_WAIT}), in a transaction of its own, so neither
 * the call it asks for at once after a full page nor any other before then
 * meets it again. It is given before the move, so a move that fails, or a
 * later throw that ends the run, loses none. The telling of people failing
 * is the telling's own mark's failure, `tell` or `limit_tell`, so a drain or
 * a return after it still runs when a channel is down, later by as long as the host waited; and a
 * `tell` run gives `passedOver`, as kind `tell`, another position it
 * gathered whose stream failed to read, and a `limit_tell` run, as kind
 * `limit_tell`, a recipient whose stream failed to read, each position once a
 * run, however many tellings and its own mark meet it. A throw
 * from any other host part the work was given, storage refusing a
 * transaction or a statement, or notify or wake failing, is not the mark's
 * own and still ends the run, as a throw
 * reading the marks does; the mark is moved a retry on first all the same,
 * so a refusal that comes back at every call, such as a constraint the
 * work's own statement breaks, holds back none after it at the next. The
 * run then throws an error that names the mark and says whether it was
 * moved, with the host's fault as its cause and that fault's message in its
 * own, even when the move fails too.
 *
 * While the workspace is closed it runs nothing and asks wake for nothing,
 * so its marks stay as they are and no alarm comes until the opening, which
 * asks for one at once: each mark then runs once, as at any other call, and
 * mail nobody asked for is timed afresh from the opening (#455, part 2).
 * It reads whether the workspace is closed once, with the page of marks, so
 * a run already under way when a close commits finishes that page, up to
 * `DUE_PAGE` marks, and may still ask wake: that work was due before the
 * close, as a call that read the workspace open just before it is ordered
 * before it. The next run reads the close and runs nothing.
 */
export async function runDue(
  host: Pick<Host, "storage" | "notify" | "wake" | "tellPeople" | "providers">,
  call: { readonly context: CallContext; readonly passedOver: (mark: PassedOver) => void },
): Promise<void> {
  const { context, passedOver } = call;
  // Read with the marks, in the one transaction, so a run counts as many transactions as before (#455, part 2).
  const read = await host.storage.transaction(async (tx) =>
    (await readWorkspaceClosed(tx)) === undefined
      ? { closed: false as const, due: await readDue(tx, { now: context.now, limit: DUE_PAGE }) }
      : { closed: true as const },
  );
  if (read.closed) return;
  const { due } = read;
  if (due.length === 0) {
    await askForEarliest(host, context.now);
    return;
  }
  await host.wake.callAt(addDuration(context.now, DUE_RETRY));
  // Every telling of the run reads every `tell` mark, and every sender's limit telling its recipients, so a
  // position that does not read would be given to `passedOver` by each, and once more by its own mark: it is
  // given once a run for each kind.
  const told = new Set<string>();
  const once = (mark: PassedOver): void => {
    if (mark.kind === "tell" || mark.kind === "limit_tell") {
      const seen = `${mark.kind} ${mark.position}`;
      if (told.has(seen)) return;
      told.add(seen);
    }
    passedOver(mark);
  };
  // Every wake of the run shares one wait for the providers, so hanging calls hold back the work after them by one
  // wait at most for the work read in the same page as the wakes; past it, by one wait for each wake that hangs
  // (#457, step 4).
  const wait = wakeWait(host);
  for (const work of due) {
    const seen: HostFaults = { met: false };
    try {
      await run(watched(host, seen), { work, context, passedOver: once, wait });
    } catch (error) {
      if (seen.met) {
        const moved = await postponeAfterHostFault(host, { work, context });
        throw hostFault({ work, error, moved });
      }
      once(
        work.kind === "collection"
          ? { kind: work.kind, delivery: work.delivery, error }
          : { kind: work.kind, position: work.position, error },
      );
      await postpone(host, { work, context });
    }
  }
  if (due.length === DUE_PAGE) {
    await host.wake.callAt(context.now);
    return;
  }
  await askForEarliest(host, context.now);
}

function postpone(
  host: Pick<Host, "storage">,
  task: { readonly work: Due; readonly context: CallContext },
): Promise<void> {
  return host.storage.transaction((tx) => postponeDue(tx, { due: task.work, until: retryAt(task) }));
}

// A retry on, but for a `wake` mark, whose providers' calls may have taken the
// run's whole wait: due a retry on from the run's time, it would be due again
// as the run ends, and a provider that hangs would be called at once for as
// long as it hangs. It is moved a retry past the wait instead.
function retryAt(task: { readonly work: Due; readonly context: CallContext }): Instant {
  const { work, context } = task;
  const from = work.kind === "wake" ? addDuration(context.now, WAKE_ANSWER_WAIT) : context.now;
  return addDuration(from, DUE_RETRY);
}

// A host part failed the work: the mark is moved a retry on all the same, so
// a fault that comes back each time, such as a statement of the work that a
// constraint refuses, holds back no mark after it at the next call. Whatever
// the move does, the run ends with the error `hostFault` makes, whose cause is
// the host's fault: a store that refused the work may refuse the move too,
// and its first error says why.
async function postponeAfterHostFault(
  host: Pick<Host, "storage">,
  task: { readonly work: Due; readonly context: CallContext },
): Promise<"moved" | "not_moved"> {
  try {
    await postpone(host, task);
    return "moved";
  } catch {
    // The move's own error is let go: the run ends with the error `hostFault`
    // makes from the host's fault, whose message says the move failed too.
    return "not_moved";
  }
}

// The run's error for a host part that failed a mark's work: it names the
// mark and whether it was moved, which the host's own error cannot, and keeps
// that error's message, for a host whose log leaves out a cause, and the
// error itself as its cause.
function hostFault(fault: {
  readonly work: Due;
  readonly error: unknown;
  readonly moved: "moved" | "not_moved";
}): Error {
  const { work, error, moved } = fault;
  const said = error instanceof Error ? error.message : typeof error;
  const retry = work.kind === "wake" ? "a retry past the providers' wait" : "a retry";
  const move = moved === "moved" ? `moved ${retry} on` : "not moved, as its move failed too";
  return new Error(
    `A host part failed the work due of kind ${work.kind} for ${work.kind === "collection" ? work.delivery : work.position}, ${move}: ${said}`,
    {
      cause: error,
    },
  );
}

/** A mark whose work threw, passed over by a call of {@link runDue}, and what its work threw. */
export type PassedOver =
  | {
      readonly kind: "collection";
      readonly position?: never;
      readonly delivery: Extract<Due, { kind: "collection" }>["delivery"];
      readonly error: unknown;
    }
  | { readonly kind: Exclude<DueKind, "collection">; readonly position: PositionId; readonly error: unknown };

async function run(
  host: Pick<Host, "storage" | "notify" | "wake" | "tellPeople" | "providers">,
  task: {
    readonly work: Due;
    readonly context: CallContext;
    readonly passedOver: (mark: PassedOver) => void;
    readonly wait: WakeWait;
  },
): Promise<void> {
  const { work, context, passedOver, wait } = task;
  switch (work.kind) {
    case "collection":
      await expireCollection(host, { delivery: work.delivery, context });
      return;
    case "returns":
      await returnUncollected(host, { position: work.position, context });
      return;
    case "drain":
      await expireDrain(host, { command: { position: work.position }, context });
      return;
    case "unasked":
      await lapseUnasked(host, { position: work.position, context });
      return;
    case "tell":
      await tellLapsed(host, {
        position: work.position,
        context,
        passedOver: ({ position, error }) => passedOver({ kind: "tell", position, error }),
      });
      return;
    case "session_returns":
      await returnReplacedSessionMail(host, { position: work.position, context });
      return;
    case "standing_join":
      await tellStandingJoin(host, work.position);
      return;
    case "limit_tell":
      await tellLimitsReached(host, {
        position: work.position,
        context,
        passedOver: ({ position, error }) => passedOver({ kind: "limit_tell", position, error }),
      });
      return;
    case "wake":
      await askWake(host, { position: work.position, context, wait });
      return;
    case "wake_answer":
      await expireWakeAnswer(host, { position: work.position, context });
      return;
    default:
      unreachable(work);
  }
}

/** Whether a host part the work was given has failed it since the work began. */
type HostFaults = { met: boolean };

// The host as the work is given it, which notes in `seen` each failure of a
// host part: a transaction refused or not committed, a statement refused,
// notify or wake failing (an expiry asks wake itself). The telling of people
// is given as it is: a telling the host cannot take is its own mark's failure, `tell` or `limit_tell`,
// so a channel that is down ends no run. Providers are given as they are too: a provider that fails is the
// failure of its `wake` mark, whose request then expires at its `wake_answer` mark. A transaction whose own work threw is not the store's failure, so
// a fault the work raises inside one stays the mark's own.
function watched(
  host: Pick<Host, "storage" | "notify" | "wake" | "tellPeople" | "providers">,
  seen: HostFaults,
): Pick<Host, "storage" | "notify" | "wake" | "tellPeople" | "providers"> {
  const storage: Storage = {
    transaction: async (work) => {
      // The work's own error, kept to tell it by identity: a store that fails
      // as it undoes the work rejects with an error of its own, its fault.
      let thrown: { readonly error: unknown } | undefined;
      try {
        return await host.storage.transaction(async (tx) => {
          try {
            return await work(watchedTransaction(tx, seen));
          } catch (error) {
            thrown = { error };
            throw error;
          }
        });
      } catch (error) {
        if (thrown === undefined || thrown.error !== error) seen.met = true;
        throw error;
      }
    },
  };
  const notify: Notify = {
    mailWaiting: (position) => noted(() => host.notify.mailWaiting(position), seen),
  };
  const wake: Wake = { callAt: (at) => noted(() => host.wake.callAt(at), seen) };
  return { storage, notify, wake, tellPeople: host.tellPeople, providers: host.providers };
}

function watchedTransaction(tx: StorageTransaction, seen: HostFaults): StorageTransaction {
  return {
    exec: (sql, params) => noted(() => tx.exec(sql, params), seen),
    query: (sql, params) => noted(() => tx.query(sql, params), seen),
  };
}

// The part is called inside the `try`, so a part that throws before it
// returns its promise is noted as one that rejects is.
async function noted<T>(call: () => Promise<T>, seen: HostFaults): Promise<T> {
  try {
    return await call();
  } catch (error) {
    seen.met = true;
    throw error;
  }
}

// Wake keeps one time, and the call that spent it may have been asked for by
// an earlier mark than the ones still waiting, whose asks it absorbed; so a
// call asks for the earliest mark left, even when nothing was due.
async function askForEarliest(host: Pick<Host, "storage" | "wake">, now: Instant): Promise<void> {
  const next = await host.storage.transaction((tx) => earliestDue(tx, { now }));
  if (next !== undefined) await host.wake.callAt(next);
}
