/**
 * Ends every `switch` over a union. Passing the value here makes the compiler
 * prove that every case was handled: a missed case leaves a value whose type
 * is not `never`, and the build fails.
 */
export function unreachable(value: never): never {
  throw new Error(`Unreachable: ${JSON.stringify(value)}`);
}
