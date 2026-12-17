import { DurableObject } from "cloudflare:workers";
import {
  type CallContext,
  type Host,
  instant,
  openWorkspace,
  Secret,
  type Storage,
  serveHttp,
  silentNotify,
  unavailableRunner,
} from "@politburo/core";
import { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";
import { faultResponse, logFault } from "../fault/fault.ts";
import { ObjectWake } from "../object-wake/object-wake.ts";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { type WorkspaceId, workspaceId } from "../workspace-id/workspace-id.ts";
import { WorkspaceSecrets } from "../workspace-secrets/workspace-secrets.ts";

/**
 * One workspace: one Durable Object, named by the workspace, holding its
 * event log and query models in the object's built-in SQLite.
 *
 * It keeps nothing of the workspace in memory. The platform may evict the
 * object between any two calls, and a new instance reads only what was
 * committed. `storage` is the core's view of the object's SQLite; it is a
 * field, not a method, so it is not callable over RPC.
 */
export class WorkspaceObject extends DurableObject {
  readonly storage: Storage;
  readonly #wake: ObjectWake;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.storage = new DurableObjectStorageAdapter(ctx.storage);
    this.#wake = new ObjectWake(ctx.storage);
  }

  /**
   * Answers one request to this workspace, called by the Worker over RPC
   * with the workspace the path named, the name this object was got by, and
   * the request with its path starting at `/v1`. Opens the workspace, which
   * changes nothing once it is up to date, and passes the request to the
   * core's `serveHttp` with a host made for this request and a fresh call
   * context: the platform's clock, and a random UUID for each new id.
   *
   * A receive that asked to wait is answered at once: the core's `wait` is
   * not held yet, which is a correct answer, since the wait asked for is the
   * longest.
   *
   * A throw is a fault. It is logged here, where it was met, and answered
   * 500 with a fixed body, so no detail of it leaves the object.
   */
  async serve(workspace: string, request: Request): Promise<Response> {
    try {
      const id = workspaceId(workspace);
      if (!id.ok) throw new Error("The Worker passed a workspace outside the id syntax");
      const context = callContext();
      await openWorkspace(this.storage, { at: context.now });
      const { response } = await serveHttp({ request, host: this.#hostFor(id.value), context });
      return response;
    } catch (error) {
      logFault("the workspace object", error);
      return faultResponse();
    }
  }

  // Made for each request from the deployment's settings, which hold nothing
  // of the workspace: the same on every request, and lost with nothing when
  // the object is evicted.
  #hostFor(workspace: WorkspaceId): Host {
    const { OWNER_TOKEN, OWNER_PERSON_ID, DEPLOYMENT_SECRET } = this.env;
    return {
      storage: this.storage,
      wake: this.#wake,
      notify: silentNotify,
      identity: new OwnerIdentity({ token: secretOf(OWNER_TOKEN), personId: OWNER_PERSON_ID }),
      secrets: new WorkspaceSecrets({ workspace, deploymentSecret: secretOf(DEPLOYMENT_SECRET) }),
      runner: unavailableRunner,
    };
  }
}

function secretOf(value: string | undefined): Secret<string> | undefined {
  return value === undefined ? undefined : new Secret(value);
}

function callContext(): CallContext {
  const now = instant(Date.now());
  if (!now.ok) throw new Error(`The platform's clock gave no instant: ${now.error.code}`);
  return { now: now.value, newId: () => crypto.randomUUID() };
}
