import type { TrialObject } from "./index.ts";

// The trial Worker's bindings, through the platform's global Cloudflare.Env,
// as the host declares its own.
declare global {
  // biome-ignore lint/style/noNamespace: the platform's types declare Env in this namespace.
  namespace Cloudflare {
    interface Env {
      readonly TRIAL: DurableObjectNamespace<TrialObject>;
      /** Secret. The trial owner's credential, presented as `Authorization: Owner <token>`. */
      readonly OWNER_TOKEN: string;
      /** Secret. What Better Auth signs its cookies and tokens with. */
      readonly AUTH_SECRET: string;
    }
  }
}
