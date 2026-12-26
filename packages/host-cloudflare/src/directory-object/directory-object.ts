import { DurableObject } from "cloudflare:workers";
import { routeUnknown } from "../host-answer/host-answer.ts";

/**
 * The deployment's directory of its people (#420): one Durable Object for
 * the whole deployment, beside the workspaces, backed by its own SQLite.
 *
 * This step brings only the class and its migration, so that every
 * deployment's configuration holds them before any step relies on them. It
 * holds nothing yet and answers every request 404 `route_unknown`, and the
 * Worker never calls it: the step with person tokens gives it its tables and
 * its first callers. A deployment whose configuration lacks the class works
 * as it does without one, and its owner is told the class is missing (see
 * `directoryMissingFor`).
 */
export class DirectoryObject extends DurableObject {
  override async fetch(_request: Request): Promise<Response> {
    return routeUnknown();
  }
}
