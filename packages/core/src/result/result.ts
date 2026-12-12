/** What every expected failure carries: a stable code a caller can switch on. */
export type DomainError = { readonly code: string };

export type Ok<T> = { readonly ok: true; readonly value: T };
export type Err<E extends DomainError> = { readonly ok: false; readonly error: E };

/**
 * The outcome of anything that can fail in an expected way. Check `ok` to
 * narrow to the value or the error. Exceptions are for bugs.
 */
export type Result<T, E extends DomainError> = Ok<T> | Err<E>;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

/** `const` keeps the code a literal, so a union of errors stays switchable. */
export function err<const E extends DomainError>(error: E): Err<E> {
  return { ok: false, error };
}
