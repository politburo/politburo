import { err, ok, type Result } from "../src/result/result.ts";
import { Secret } from "../src/secret/secret.ts";
import type { Secrets, SecretsError } from "../src/secrets/secrets.ts";

/** The fake host's secrets, fixed when it is made, as a deployment's are. */
export class FakeSecrets implements Secrets {
  readonly #values: ReadonlyMap<string, string>;

  constructor(values: ReadonlyMap<string, string> = new Map()) {
    this.#values = new Map(values);
  }

  get(name: string): Promise<Result<Secret<string>, SecretsError>> {
    const value = this.#values.get(name);
    if (value === undefined) return Promise.resolve(err({ code: "secret_absent", name }));
    return Promise.resolve(ok(new Secret(value)));
  }
}
