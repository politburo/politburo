import { worker } from "./worker/worker.ts";

// The Worker's main module. The platform reads its exports as entrypoints, so
// it exports only the Worker and the Durable Object classes its bindings name.
export { DirectoryObject } from "./directory-object/directory-object.ts";
export { WorkspaceObject } from "./workspace-object/workspace-object.ts";

// The platform runs the main module's default export as the Worker, so this
// is the one default export outside a config file.
export default worker;
