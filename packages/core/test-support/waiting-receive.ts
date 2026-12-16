import type { ReceivedMail, ReceiveError } from "../src/mailbox/mailbox.ts";
import type { MailboxCaller } from "../src/mailbox-caller/mailbox-caller.ts";
import type { Result } from "../src/result/result.ts";
import type { FakeNotify } from "./fake-notify.ts";

// The fake host's waiting receive. The core's receive returns at once; a
// host that offers a waiting receive holds a call that found nothing, and
// asks the core again when the notice for that mailbox comes, or answers
// with nothing when its own time limit ends. The core keeps nothing between
// the asks: each is a call of its own.

/**
 * Asks with `ask` until it returns mail or a refusal, waiting between asks
 * for the next notice for the caller's position, or until `limit` settles,
 * when it answers with the last empty receive. A person is never notified,
 * so a person's waiting receive ends only at the limit.
 *
 * The hold on the next notice is taken before each ask, so a notice that
 * comes while the core is answering is not missed.
 */
export async function receiveWaiting(
  notify: FakeNotify,
  waiting: {
    readonly caller: MailboxCaller;
    readonly ask: () => Promise<Result<ReceivedMail, ReceiveError>>;
    readonly limit: Promise<void>;
  },
): Promise<Result<ReceivedMail, ReceiveError>> {
  const { caller, ask } = waiting;
  const limit = waiting.limit.then(() => "limit" as const);
  for (;;) {
    const notice =
      caller.kind === "position"
        ? notify.nextNotice(caller.position).then(() => "notice" as const)
        : new Promise<never>(() => {});
    const answer = await ask();
    if (!answer.ok || answer.value.notices.length > 0) return answer;
    if ((await Promise.race([notice, limit])) === "limit") return answer;
  }
}
