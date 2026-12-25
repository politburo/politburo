import type { FakeNotify } from "./fake-notify.ts";

// The fake host's waiting receive. The core's receive answers at once; for a
// receive that asked to wait and found nothing, `serveHttp` gives the host,
// beside the response, the position whose notice ends the wait and the
// longest wait. The host holds the call and serves the same request again at
// the notice, and once more when the wait ends, so the answer sent is made at
// the moment it is sent, as the Cloudflare host's is. The core keeps nothing
// between the asks: each is a call of its own.

/** One ask as the host sees it: the answer, and the wait to hold first when the core gave one. */
export type HeldAsk<A> = {
  readonly answer: A;
  readonly wait?: { readonly position: string; readonly longest: number };
};

/**
 * Serves a request with `serve` and, while the core asks for a wait, holds it:
 * until the next notice for the wait's position, then serves it again, or
 * until the promise `limit` makes from the longest wait settles, then serves
 * it a last time and gives that answer, since an answer made when the hold
 * began says what held then: a draining session's time left among it (#362).
 * The limit runs from the first ask, as a host's hold on one call does.
 *
 * The host learns the position only from the first answer, so it takes its
 * hold on the next notice and then serves the request once more before it
 * waits: a notice that came while the core was answering is not missed, at
 * the cost of one ask that finds what the first found.
 */
export async function holdReceive<A>(
  notify: FakeNotify,
  held: { readonly serve: () => Promise<HeldAsk<A>>; readonly limit: (longest: number) => Promise<void> },
): Promise<A> {
  const first = await held.serve();
  if (first.wait === undefined) return first.answer;
  const { position, longest } = first.wait;
  const limit = held.limit(longest).then(() => "limit" as const);
  for (;;) {
    const notice = notify.nextNotice(position).then(() => "notice" as const);
    const asked = await held.serve();
    if (asked.wait === undefined) return asked.answer;
    if ((await Promise.race([notice, limit])) === "limit") return (await held.serve()).answer;
  }
}
