import { type Id, type IdConstructor, idConstructor } from "@politburo/core";

/**
 * A workspace's id, as the path names it: `/w/<workspace>/v1/...`. It has the
 * core's id syntax, so it is safe in a URL path and a log line, and it holds
 * no colon, which keeps any later key derived from the deployment secret
 * under a labelled message apart from every workspace's credential key.
 */
export type WorkspaceId = Id<"WorkspaceId">;

export const workspaceId: IdConstructor<"WorkspaceId"> = idConstructor("WorkspaceId");
