import type { Providers, WakeAnswer, WakeCall, WakeMethod, WakeTarget } from "../src/providers/providers.ts";

/**
 * The fake host's providers: it offers the methods it is given, for every
 * target, and answers each request as it is told, recording what it was
 * asked, for a test to read. It offers none unless given some, as
 * `noProviders` does.
 */
export class FakeProviders implements Providers {
  readonly #offered: WakeTarget[] = [];
  readonly #requested: WakeCall[] = [];
  #methods: readonly WakeMethod[] = [];
  #answer: (call: WakeCall) => Promise<WakeAnswer> = () => Promise.resolve({ kind: "accepted" });

  offers(target: WakeTarget): Promise<readonly WakeMethod[]> {
    this.#offered.push(target);
    return Promise.resolve(this.#methods);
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
