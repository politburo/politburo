import { DurableObject } from "cloudflare:workers";
import type { Storage } from "@politburo/core";
import { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";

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

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.storage = new DurableObjectStorageAdapter(ctx.storage);
  }
}
