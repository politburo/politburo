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
import { faultResponse, logFault, routeUnknown } from "../host-answer/host-answer.ts";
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
   * with the request's path starting at `/v1`. The workspace is the name
   * this object was got by, which the platform gives it, so no caller can
   * name another. Opens the workspace, which changes nothing once it is up to
   * date, and passes the request to the core's `serveHttp` with a host made
   * for this request and a fresh call context: the platform's clock, and a
   * random UUID for each new id.
   *
   * A workspace comes into being at the first request from a person, the
   * owner. Any other request to a workspace never opened is 404
   * `route_unknown` and writes nothing, so a caller with no credential cannot
   * make the deployment keep a database for every name it sends.
   *
   * A receive that asked to wait is answered at once: the core's `wait` is
   * not held yet, which is a correct answer, since the wait asked for is the
   * longest.
   *
   * A throw is a fault. It is logged here, where it was met, and answered
   * 500 with a fixed body, so no detail of it leaves the object.
   */
  async serve(request: Request): Promise<Response> {
    try {
      const name = this.ctx.id.name;
      const id = name === undefined ? undefined : workspaceId(name);
      if (id === undefined || !id.ok) throw new Error("A workspace object was got by no name in the id syntax");
      const host = this.#hostFor(id.value);
      if (!(await this.#opened()) && (await host.identity.identify(request)).kind !== "person") {
        return routeUnknown();
      }
      const context = callContext();
      await openWorkspace(this.storage, { at: context.now });
      const { response } = await serveHttp({ request, host, context });
      return response;
    } catch (error) {
      logFault("the workspace object", error);
      return faultResponse();
    }
  }

  // Whether the workspace was ever opened: its database holds a table. The
  // platform's own tables, named `_cf_`, do not count.
  async #opened(): Promise<boolean> {
    const tables = await this.storage.transaction((tx) => tx.query(OWN_TABLES, []));
    return tables.length > 0;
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

const OWN_TABLES =
  "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' LIMIT 1";

function secretOf(value: string | undefined): Secret<string> | undefined {
  return value === undefined ? undefined : new Secret(value);
}

function callContext(): CallContext {
  const now = instant(Date.now());
  if (!now.ok) throw new Error(`The platform's clock gave no instant: ${now.error.code}`);
  return { now: now.value, newId: () => crypto.randomUUID() };
}
