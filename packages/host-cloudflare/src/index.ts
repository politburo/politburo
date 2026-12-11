import { unreachable } from "@politburo/core";

/** Placeholder until the Cloudflare host package (#9) adds the Worker. */
export const host: { readonly name: "cloudflare"; readonly unreachable: typeof unreachable } = {
  name: "cloudflare",
  unreachable,
};
