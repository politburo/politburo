import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { SessionLink } from "../session-link/session-link.ts";
import { type Duration, duration } from "../time/time.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";

// The host's eighth part (#14, step 3): the way to ask a provider to wake a
// position whose asks lapsed with no session present. It sits in a folder of
// its own so the position, whose events name a method and a request, can
// name them without importing the wake request's run, which imports the
// position.

/** A wake method the host offers for a position, such as a routine's name: the host's to name. */
export type WakeMethod = Id<"WakeMethod">;
export const wakeMethod: IdConstructor<"WakeMethod"> = idConstructor("WakeMethod");

/** A request for a wake: the id `WakeRequested` records, which its answer names. */
export type WakeRequestId = Id<"WakeRequestId">;
export const wakeRequestId: IdConstructor<"WakeRequestId"> = idConstructor("WakeRequestId");

/** The provider's own id for the session it started, where it gives one. */
export type ProviderSessionId = Id<"ProviderSessionId">;
export const providerSessionId: IdConstructor<"ProviderSessionId"> = idConstructor("ProviderSessionId");

/** The provider's code for a request it refused. */
export type ProviderCode = Id<"ProviderCode">;
export const providerCode: IdConstructor<"ProviderCode"> = idConstructor("ProviderCode");

/**
 * How long a wake request waits for its answer before it is recorded as
 * expired: two minutes. A run cut off between the request and the call to
 * the provider, or a call that never answers, leaves the request unanswered,
 * and its `wake_answer` mark falls due this long after it. There is no
 * retry: a call that got no answer counts as one that may have been made.
 */
export const WAKE_ANSWER_WAIT: Duration = waitFor(2 * 60_000);

function waitFor(milliseconds: number): Duration {
  const made = duration(milliseconds);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}

/** The position a wake is for, by where it sits in its topology and the binding whose asks lapsed. */
export type WakeTarget = {
  readonly position: PositionId;
  readonly topology: TopologyName;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  readonly generation: number;
};

/**
 * One try of one method for a target. It carries no message body, reference
 * or credential: a wake gives only the fixed notice, and a method's token is
 * the host's secret.
 */
export type WakeCall = WakeTarget & { readonly request: WakeRequestId; readonly method: WakeMethod };

/**
 * What a provider answered: it took the request, with the session it started
 * and that session's web address where it gives them; the method does not
 * apply to this target, judged by the provider when it was asked, or by the
 * adapter without asking it, which the record of the answer keeps apart; or
 * it refused, with its own code.
 */
export type WakeAnswer =
  | { readonly kind: "accepted"; readonly session?: ProviderSessionId; readonly link?: SessionLink }
  | { readonly kind: "not_applicable"; readonly judgedBy: "provider" | "adapter" }
  | { readonly kind: "rejected"; readonly code: ProviderCode };

/**
 * The way the core asks for a position to be woken (#14, step 3). `offers`
 * says which methods the host can try for a target, in the order to try
 * them, and `request` tries one. The core wakes no one except through this
 * part, and it never calls a provider itself: a provider adapter does, and
 * an adapter may use the `Runner` to run a provider's CLI, which is the
 * difference between the two. `Runner` runs a process and knows nothing of
 * wakes; `Providers` knows the methods and their answers.
 *
 * The core records the request before it calls `request`, so a call that
 * throws, or does not settle within {@link WAKE_ANSWER_WAIT} by the signal
 * `within` gives, is one that may have been made, and is not made again: the
 * core stops waiting for it, and the request is recorded as expired once it
 * has waited that long. An answer that settles after that is not kept, since
 * nothing waits for it once the run has ended. A target the host has no method for gets an empty
 * list, and nothing is recorded. Both are called outside any storage
 * transaction. A method that does not apply is best left out of `offers`;
 * an adapter that finds so only when it is asked says it judged so itself,
 * so the record never puts its judgement in the provider's mouth.
 *
 * `present: false` is not proof that nobody is there: a session may be open
 * and waiting for its person. An adapter must not assume the position is
 * empty (step 4's first question).
 *
 * A host with no way to wake anyone passes {@link noProviders}.
 */
export interface Providers {
  offers(target: WakeTarget): Promise<readonly WakeMethod[]>;
  request(call: WakeCall): Promise<WakeAnswer>;
  /**
   * A signal that aborts once `wait` has passed, from when it is asked for.
   * The core asks for one in each alarm run, before that run's first call to
   * `offers` or `request`, shares it among every call of the run, begins no
   * call once it has aborted, and stops waiting for a call when it aborts, so
   * calls that never settle hold back the run's other due work by one wait
   * at most. Timers belong to the host, so the core cannot make one itself.
   */
  within(wait: Duration): AbortSignal;
}

/**
 * The plain default: no method is offered, so no wake is asked for and no
 * wake event is written. `request` is never called while nothing is offered,
 * and throws if it is, as a bug.
 */
export const noProviders: Providers = {
  offers: () => Promise.resolve([]),
  request: (call) => Promise.reject(new Error(`No method is offered, and ${call.method} was asked for`)),
  // Its calls settle at once, so the signal never needs to abort.
  within: () => new AbortController().signal,
};
