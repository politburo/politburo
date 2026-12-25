import { returnUncollected } from "../delivery-return/delivery-return.ts";
import { expireDrain } from "../drain-end/drain-end.ts";
import { DUE_PAGE, DUE_RETRY, type Due, type DueKind, earliestDue, postponeDue, readDue } from "../due/due.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import type { Notify } from "../notify/notify.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { Storage, StorageTransaction } from "../storage/storage.ts";
import { addDuration } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import type { Wake } from "../wake/wake.ts";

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
 * left as it was. When something is due it first asks to be called a
 * retry's time later ({@link DUE_RETRY}), so a call cut off partway is called
 * again and finds the marks it left; once it has run the page, it asks for the
 * earliest mark left, or at once if its page was full. The retry's call, when
 * the run finished, finds nothing and asks nothing more.
 *
 * A mark whose work throws is passed over, so it holds back none after it
 * (25 Dec 2026, the owners' ruling on #330): it is moved a retry's time on,
 * in a transaction of its own, so neither the call it asks for at once after
 * a full page nor any other before then meets it again, and it is given to
 * `passedOver`, with what was thrown, for the host to log, since the core does
 * not log. It is given at once, so a later throw that ends the run loses
 * none. A throw from a host part the work was given, storage refusing a
 * transaction or a statement, or notify or wake failing, is not the mark's
 * own and still ends the run, as a throw reading or moving the marks does:
 * the mark is left as it was, for the retry this call asked for first.
 */
export async function runDue(
  host: Pick<Host, "storage" | "notify" | "wake">,
  call: { readonly context: CallContext; readonly passedOver: (mark: PassedOver) => void },
): Promise<void> {
  const { context, passedOver } = call;
  const due = await host.storage.transaction((tx) => readDue(tx, { now: context.now, limit: DUE_PAGE }));
  if (due.length === 0) {
    await askForEarliest(host);
    return;
  }
  await host.wake.callAt(addDuration(context.now, DUE_RETRY));
  for (const work of due) {
    const seen: HostFaults = { met: false };
    try {
      await run(watched(host, seen), { work, context });
    } catch (error) {
      if (seen.met) throw error;
      await host.storage.transaction((tx) =>
        postponeDue(tx, { due: work, until: addDuration(context.now, DUE_RETRY) }),
      );
      passedOver({ kind: work.kind, position: work.position, error });
    }
  }
  if (due.length === DUE_PAGE) {
    await host.wake.callAt(context.now);
    return;
  }
  await askForEarliest(host);
}

/** A mark whose work threw, passed over by a call of {@link runDue}, and what its work threw. */
export type PassedOver = { readonly kind: DueKind; readonly position: PositionId; readonly error: unknown };

async function run(
  host: Pick<Host, "storage" | "notify" | "wake">,
  task: { readonly work: Due; readonly context: CallContext },
): Promise<void> {
  const { work, context } = task;
  switch (work.kind) {
    case "returns":
      await returnUncollected(host, { position: work.position, context });
      return;
    case "drain":
      await expireDrain(host, { command: { position: work.position }, context });
      return;
    default:
      unreachable(work.kind);
  }
}

/** Whether a host part the work was given has failed it since the work began. */
type HostFaults = { met: boolean };

// The host as the work is given it, which notes in `seen` each failure of a
// host part: a transaction refused or not committed, a statement refused,
// notify or wake failing (an expiry asks wake itself). A transaction whose
// own work threw is not the store's failure, so a fault the work raises
// inside one stays the mark's own.
function watched(
  host: Pick<Host, "storage" | "notify" | "wake">,
  seen: HostFaults,
): Pick<Host, "storage" | "notify" | "wake"> {
  const storage: Storage = {
    transaction: async (work) => {
      let workThrew = false;
      try {
        return await host.storage.transaction(async (tx) => {
          try {
            return await work(watchedTransaction(tx, seen));
          } catch (error) {
            workThrew = true;
            throw error;
          }
        });
      } catch (error) {
        if (!workThrew) seen.met = true;
        throw error;
      }
    },
  };
  const notify: Notify = {
    mailWaiting: (position) => noted(host.notify.mailWaiting(position), seen),
  };
  const wake: Wake = { callAt: (at) => noted(host.wake.callAt(at), seen) };
  return { storage, notify, wake };
}

function watchedTransaction(tx: StorageTransaction, seen: HostFaults): StorageTransaction {
  return {
    exec: (sql, params) => noted(tx.exec(sql, params), seen),
    query: (sql, params) => noted(tx.query(sql, params), seen),
  };
}

async function noted<T>(call: Promise<T>, seen: HostFaults): Promise<T> {
  try {
    return await call;
  } catch (error) {
    seen.met = true;
    throw error;
  }
}

// Wake keeps one time, and the call that spent it may have been asked for by
// an earlier mark than the ones still waiting, whose asks it absorbed; so a
// call asks for the earliest mark left, even when nothing was due.
async function askForEarliest(host: Pick<Host, "storage" | "wake">): Promise<void> {
  const next = await host.storage.transaction((tx) => earliestDue(tx));
  if (next !== undefined) await host.wake.callAt(next);
}
