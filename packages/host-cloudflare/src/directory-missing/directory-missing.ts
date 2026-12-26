/**
 * What the owner of a deployment whose configuration has no directory is
 * told: that it is missing, and what to add. The smoke run says it, and
 * `person add` will refuse in the same words on such a deployment (the
 * owners' ruling on #420, 26 Dec 2026), so it sits in the host's source,
 * where the Worker may import it, in a module of its own that names nothing
 * of the platform, since the smoke run's tools are compiled without the
 * Workers types.
 */
export const DIRECTORY_MISSING_NOTE =
  'This deployment\'s configuration has no directory of its people: the Worker was given no DIRECTORY binding. It works as before, but people other than the owner can be added only once it has one. Add the binding { "name": "DIRECTORY", "class_name": "DirectoryObject" } to durable_objects.bindings and the migration { "tag": "v2", "new_sqlite_classes": ["DirectoryObject"] } to migrations in the deployment\'s own Wrangler file, as wrangler.deploy.example.jsonc in packages/host-cloudflare shows, then deploy again.';
