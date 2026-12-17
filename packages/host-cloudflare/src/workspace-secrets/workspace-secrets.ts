import {
  CREDENTIAL_KEY_MIN_BYTES,
  CREDENTIAL_KEY_NAME,
  err,
  ok,
  type Result,
  Secret,
  type Secrets,
  type SecretsError,
} from "@politburo/core";
import type { WorkspaceId } from "../workspace-id/workspace-id.ts";

/** The shortest deployment secret accepted, in bytes of its UTF-8 text: the core's bound on a credential key. */
export const DEPLOYMENT_SECRET_MIN_BYTES: number = CREDENTIAL_KEY_MIN_BYTES;

/**
 * One workspace's secrets, derived from the deployment's one secret. The
 * only name held is the core's `credential_key`: HMAC-SHA-256 of the
 * workspace id, as UTF-8, under the deployment secret's UTF-8 text, written
 * as 64 lowercase hex digits. So each workspace has its own key, a code or
 * token issued in one is refused in every other, and no key is stored
 * anywhere: it is computed again for each request, as the core's credentials
 * are. The hex text is 64 bytes, past the core's 32, and carries all 256 bits.
 *
 * A deployment with no deployment secret, or one shorter than
 * {@link DEPLOYMENT_SECRET_MIN_BYTES}, cannot give a key: asking for one
 * throws, a fault in the deployment's set-up that no caller can mend. Asking
 * for any other name is `secret_absent`.
 */
export class WorkspaceSecrets implements Secrets {
  readonly #workspace: WorkspaceId;
  readonly #deploymentSecret: Secret<string> | undefined;

  constructor(held: { readonly workspace: WorkspaceId; readonly deploymentSecret: Secret<string> | undefined }) {
    this.#workspace = held.workspace;
    this.#deploymentSecret = held.deploymentSecret;
  }

  async get(name: string): Promise<Result<Secret<string>, SecretsError>> {
    if (name !== CREDENTIAL_KEY_NAME) return err({ code: "secret_absent", name });
    return ok(await credentialKeyOf(this.#workspace, this.#deploymentSecret));
  }
}

async function credentialKeyOf(
  workspace: WorkspaceId,
  deploymentSecret: Secret<string> | undefined,
): Promise<Secret<string>> {
  if (deploymentSecret === undefined) {
    throw new Error("The deployment has no DEPLOYMENT_SECRET: no workspace has a credential key");
  }
  const bytes = new TextEncoder().encode(deploymentSecret.reveal());
  if (bytes.length < DEPLOYMENT_SECRET_MIN_BYTES) {
    throw new Error(
      `DEPLOYMENT_SECRET is ${bytes.length} bytes; a credential key is derived only from ${DEPLOYMENT_SECRET_MIN_BYTES} or more`,
    );
  }
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const code = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(workspace));
  return new Secret(Array.from(new Uint8Array(code), (byte) => byte.toString(16).padStart(2, "0")).join(""));
}
