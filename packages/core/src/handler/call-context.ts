import type { Instant } from "../time/time.ts";

/**
 * What the host passes with every call into the core: the time, and a source
 * of new ids. The core never reads a clock or a random source itself, so a
 * test fixes both, and replaying a call gives the same result.
 *
 * It is a value for one call, not a host interface: it is made fresh for each
 * call and holds no state the core may keep.
 */
export type CallContext = {
  /** The control plane's time for this call. Events record it as `recordedAt`. */
  readonly now: Instant;
  /**
   * A new id, different on every call, in the id syntax (see `idConstructor`).
   * A model brands it with the constructor for the kind of id it needs.
   */
  readonly newId: () => string;
  /** Shared only by asks of one held receive. A host that asks once can omit it. */
  readonly receiveBudget?: { remaining: number };
};
