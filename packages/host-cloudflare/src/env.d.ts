import type { WorkspaceObject } from "./workspace-object/workspace-object.ts";

// The bindings the Worker is given, as wrangler.jsonc declares them. The
// platform's types name them through the global Cloudflare.Env interface, and
// a namespace is the only way to add to it.
declare global {
  // biome-ignore lint/style/noNamespace: the platform's types declare Env in this namespace.
  namespace Cloudflare {
    interface Env {
      readonly WORKSPACE: DurableObjectNamespace<WorkspaceObject>;
    }
  }
}
