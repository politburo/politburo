import type { Providers, WakeAnswer, WakeCall, WakeMethod, WakeTarget } from "../src/providers/providers.ts";
import type { Duration } from "../src/time/time.ts";

/**
 * The fake host's providers: it offers the methods it is given, for every
 * target, and answers each request as it is told, recording what it was
 * asked, for a test to read. It offers none unless given some, as
 * `noProviders` does. The signals `within` gives abort only when a test
 * says the wait has passed, with `waitPassed`.
 */
export class FakeProviders implements Providers {
  readonly #offered: WakeTarget[] = [];
  readonly #requested: WakeCall[] = [];
  #methods: readonly WakeMethod[] = [];
  #answer: (call: WakeCall) => Promise<WakeAnswer> = () => Promise.resolve({ kind: "accepted" });
  #offers: ((target: WakeTarget) => Promise<readonly WakeMethod[]>) | undefined;
  readonly #waits: { readonly wait: Duration; readonly controller: AbortController }[] = [];

  offers(target: WakeTarget): Promise<readonly WakeMethod[]> {
    this.#offered.push(target);
    return this.#offers === undefined ? Promise.resolve(this.#methods) : this.#offers(target);
  }

  within(wait: Duration): AbortSignal {
    const controller = new AbortController();
    this.#waits.push({ wait, controller });
    return controller.signal;
  }

  /** Aborts every signal `within` has given that has not aborted yet, as their waits passing would. */
  waitPassed(): void {
    for (const { controller } of this.#waits) controller.abort();
  }

  /** The wait each signal was asked for with, in order. */
  get waits(): readonly Duration[] {
    return this.#waits.map(({ wait }) => wait);
  }

  /** Answers every `offers` from now on as `offers` does, in place of the methods `offer` gave. */
  offerWith(offers: (target: WakeTarget) => Promise<readonly WakeMethod[]>): void {
    this.#offers = offers;
  }

  request(call: WakeCall): Promise<WakeAnswer> {
    this.#requested.push(call);
    return this.#answer(call);
  }

  /** Offers `methods`, in their order, for every target from now on. */
  offer(methods: readonly WakeMethod[]): void {
    this.#methods = methods;
  }

  /** Answers every request from now on as `answer` does; it may throw or reject, as a provider may. */
  answerWith(answer: (call: WakeCall) => Promise<WakeAnswer>): void {
    this.#answer = answer;
  }

  /** Every target asked about, in order. */
  get offered(): readonly WakeTarget[] {
    return [...this.#offered];
  }

  /** Every request made, in order. */
  get requested(): readonly WakeCall[] {
    return [...this.#requested];
  }
}
