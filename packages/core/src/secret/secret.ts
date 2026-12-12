// Node's console.log and util.inspect call a method under this registered
// symbol, if there is one, and print what it returns. The core cannot import
// node:util to get the symbol, and does not need to: Symbol.for gives the same
// one. Runtimes that do not know the symbol ignore the method.
const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

const REDACTED = "redacted";

/**
 * Wraps a token or credential so it cannot leak by accident. Converted to a
 * string, serialised to JSON or printed by Node, it gives "redacted". The
 * value comes out only through {@link Secret.reveal}, which makes every use
 * of the real value easy to find.
 *
 * The value is in a `#private` field, so it is not a property: spreading,
 * cloning or walking the object does not reach it.
 */
export class Secret<T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  /** The wrapped value. Call it only where the value is used, never to log. */
  reveal(): T {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  // Defined here, not as a method: under isolatedDeclarations a class cannot
  // declare a member named by a computed symbol. It also keeps a Node detail
  // out of the type.
  static {
    Object.defineProperty(Secret.prototype, inspectCustom, { value: (): string => REDACTED });
  }
}
