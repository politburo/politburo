import type { Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";

/** The secret asked for does not exist. The name is not secret, so it is carried. */
export type SecretsError = { readonly code: "secret_absent"; readonly name: string };

/**
 * A named secret the host holds outside the workspace's storage, such as the
 * key that encrypts stored credentials.
 *
 * The value comes back wrapped in a `Secret`, so it cannot be printed or
 * serialised by accident. A name the host does not hold is an expected
 * failure, `secret_absent`, never an empty value. Names are compared exactly.
 */
export interface Secrets {
  get(name: string): Promise<Result<Secret<string>, SecretsError>>;
}
