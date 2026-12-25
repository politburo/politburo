import { returnUncollected } from "../delivery-return/delivery-return.ts";
import { expireDrain } from "../drain-end/drain-end.ts";
import { DUE_PAGE, DUE_RETRY, earliestDue, readDue } from "../due/due.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { addDuration } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";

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
 */
export async function runDue(
  host: Pick<Host, "storage" | "notify" | "wake">,
  call: { readonly context: CallContext },
): Promise<void> {
  const { context } = call;
  const due = await host.storage.transaction((tx) => readDue(tx, { now: context.now, limit: DUE_PAGE }));
  if (due.length === 0) {
    await askForEarliest(host);
    return;
  }
  await host.wake.callAt(addDuration(context.now, DUE_RETRY));
  for (const work of due) {
    switch (work.kind) {
      case "returns":
        await returnUncollected(host, { position: work.position, context });
        break;
      case "drain":
        await expireDrain(host, { command: { position: work.position }, context });
        break;
      default:
        unreachable(work.kind);
    }
  }
  if (due.length === DUE_PAGE) {
    await host.wake.callAt(context.now);
    return;
  }
  await askForEarliest(host);
}

// Wake keeps one time, and the call that spent it may have been asked for by
// an earlier mark than the ones still waiting, whose asks it absorbed; so a
// call asks for the earliest mark left, even when nothing was due.
async function askForEarliest(host: Pick<Host, "storage" | "wake">): Promise<void> {
  const next = await host.storage.transaction((tx) => earliestDue(tx));
  if (next !== undefined) await host.wake.callAt(next);
}
