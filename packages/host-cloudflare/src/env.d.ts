import type { DirectoryObject } from "./directory-object/directory-object.ts";
import type { WorkspaceObject } from "./workspace-object/workspace-object.ts";

// The bindings the Worker is given: those wrangler.jsonc declares, and
// HOST_VERSION, which it does not, since a deployment from a checkout leaves
// it unset and a published host package, once there is one (#375), will set
// it. The platform's types name them through the global Cloudflare.Env
// interface, and a namespace is the only way to add to it.
declare global {
  // biome-ignore lint/style/noNamespace: the platform's types declare Env in this namespace.
  namespace Cloudflare {
    interface Env {
      readonly WORKSPACE: DurableObjectNamespace<WorkspaceObject>;
      /** The deployment's directory of its people (#420). Absent where a deployment's own configuration lacks the class: the Worker works as it did before there was one, and tells the owner it is missing. */
      readonly DIRECTORY?: DurableObjectNamespace<DirectoryObject>;
      /** Secret. The owner's credential, presented as `Authorization: Owner <token>`; 32 bytes or more. Absent: nobody is the owner. */
      readonly OWNER_TOKEN?: string;
      /** Setting. The person id the owner token identifies, in every workspace. */
      readonly OWNER_PERSON_ID?: string;
      /** Secret. What each workspace's credential key, and the person tokens' key, is derived from; 32 bytes or more. */
      readonly DEPLOYMENT_SECRET?: string;
      /** Setting. The host's limit on a held receive, in milliseconds, from 1000 to 300000. Absent: 50000. */
      readonly RECEIVE_HOLD_LIMIT_MS?: string;
      /** Secret. The https address of the webhook a person is told through, which takes a POST of `{"text": "..."}`. Absent: nobody is told. */
      readonly TELL_WEBHOOK_URL?: string;
      /** Serve browser pages only here when the deployment has a separate web address. */
      readonly WEB_ORIGIN?: string;
      /** Setting. The host's version, which a published package's settings will name (#375), told to the owner alone. Absent: told to nobody. */
      readonly HOST_VERSION?: string;
    }

    // The main module, so `exports.default` in the tests is typed as the Worker.
    interface GlobalProps {
      mainModule: typeof import("./index.ts");
    }
  }
}
