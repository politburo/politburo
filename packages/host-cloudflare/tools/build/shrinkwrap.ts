import { parse } from "yaml";

// The npm shrinkwrap the host's package publishes (#375, step 4): Wrangler's
// tree as pnpm's lockfile resolves it, so `npx` installs the packages the
// tests ran, each at the version and integrity the lockfile records, and not
// what npm would resolve afresh from the registry, which may be newer than the
// pin rules allow. It is made from the lockfile at each build, so it cannot
// drift from it.

const REGISTRY = "https://registry.npmjs.org";

type Entry = {
  readonly version: string;
  readonly resolved: string;
  readonly integrity: string;
  readonly optional?: true;
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly libc?: readonly string[];
  readonly bin?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
};

/** One package of the lockfile: its own fields, and its dependencies by snapshot key. */
type Locked = {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly platform: Pick<Entry, "os" | "cpu" | "libc">;
  readonly bin?: Readonly<Record<string, string>>;
  readonly dependencies: readonly (readonly [string, string])[];
  readonly optionalDependencies: readonly (readonly [string, string])[];
};

/**
 * The shrinkwrap for a package named `name` at `version` whose dependencies are `dependencies`, each
 * resolved as `lockfile` (pnpm's `pnpm-lock.yaml`, as text) resolves it for `importer`, the workspace
 * package that declares them. Packages are laid out as npm lays out a tree: each at the top unless a
 * different version is already on its path there, and then beneath the package that needs it.
 * pnpm's lockfile says only that a package has commands, while npm links a command only from the
 * map a shrinkwrap entry gives, so `binOf` gives a package's map, read from its own manifest.
 */
export function shrinkwrapFrom(given: {
  readonly lockfile: string;
  readonly importer: string;
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly binOf: (name: string, version: string) => Readonly<Record<string, string>>;
}): Readonly<Record<string, unknown>> {
  const lock = record(parse(given.lockfile), "the lockfile");
  if (lock.lockfileVersion !== "9.0")
    throw new Error(`pnpm-lock.yaml is version ${String(lock.lockfileVersion)}, not 9.0`);
  const packages = record(lock.packages, "packages");
  const snapshots = record(lock.snapshots, "snapshots");
  const importer = record(record(lock.importers, "importers")[given.importer], `importer ${given.importer}`);
  const declared = {
    ...record(importer.dependencies ?? {}, "dependencies"),
    ...record(importer.devDependencies ?? {}, "devDependencies"),
  };

  // Each package is read once: placing it and walking its dependencies read it alike, and `binOf` reads a file.
  const known = new Map<string, Locked>();
  const read = (key: string): Locked => {
    const kept = known.get(key);
    if (kept !== undefined) return kept;
    const locked = readLocked(key);
    known.set(key, locked);
    return locked;
  };
  const readLocked = (key: string): Locked => {
    const at = key.indexOf("@", 1);
    const name = key.slice(0, at);
    const version = key.slice(at + 1).split("(")[0] ?? "";
    const own = record(packages[`${name}@${version}`], `package ${name}@${version}`);
    const snapshot = record(snapshots[key] ?? {}, `snapshot ${key}`);
    const peers = record(own.peerDependencies ?? {}, "peerDependencies");
    const peersMeta = record(own.peerDependenciesMeta ?? {}, "peerDependenciesMeta");
    // pnpm lists a peer it satisfied beside the package's own dependencies; npm installs no optional peer.
    const optionalPeer = (dependency: string) =>
      Object.hasOwn(peers, dependency) && record(peersMeta[dependency] ?? {}, "peer").optional === true;
    const edges = (field: unknown) =>
      Object.entries(record(field ?? {}, "dependencies"))
        .filter(([dependency]) => !optionalPeer(dependency))
        .map(([dependency, spec]) => [dependency, `${dependency}@${text(spec, dependency)}`] as const);
    const resolution = record(own.resolution, `resolution of ${name}@${version}`);
    const platform = Object.fromEntries(
      (["os", "cpu", "libc"] as const).flatMap((field) =>
        own[field] === undefined ? [] : [[field, strings(own[field], field)]],
      ),
    );
    return {
      name,
      version,
      ...(own.hasBin === true ? { bin: given.binOf(name, version) } : {}),
      integrity: text(resolution.integrity, `integrity of ${name}@${version}`),
      platform,
      dependencies: edges(snapshot.dependencies),
      optionalDependencies: edges(snapshot.optionalDependencies),
    };
  };

  const placed = new Map<string, Locked>();
  // Every edge as it was resolved: the package that needs it ("" for the importer), and where Node finds it.
  const resolved: {
    readonly from: string;
    readonly dependency: string;
    readonly to: string;
    readonly optional: boolean;
  }[] = [];
  // Breadth first, so each package sits as high in the tree as npm would put it.
  const queue: { readonly path: string; readonly key: string }[] = [];
  const rootEdges = Object.entries(given.dependencies).map(([dependency, pin]) => {
    const locked = record(declared[dependency], `the importer's ${dependency}`);
    if (locked.specifier !== pin)
      throw new Error(`${given.importer} declares ${dependency} ${String(locked.specifier)}, not ${pin}`);
    return { dependency, key: `${dependency}@${text(locked.version, dependency)}`, optional: false };
  });
  const inside = (path: string, folder: string) => folder === "" || `${path}/`.startsWith(folder);
  // A copy at `folder` would be what every package in it finds first, so it may go there only when no edge
  // already resolved from inside the folder, to a copy outside it, wants another version.
  const shadows = (folder: string, dependency: string, version: string) =>
    resolved.some(
      (edge) =>
        edge.dependency === dependency &&
        inside(edge.from, folder) &&
        !inside(edge.to, folder) &&
        placed.get(edge.to)?.version !== version,
    );
  const place = (
    parent: string,
    edge: { readonly dependency: string; readonly key: string; readonly optional: boolean },
  ) => {
    const locked = read(edge.key);
    const from = parent === "" ? "" : parent.slice(0, -1);
    // The nearest package of that name on the parent's path is the one Node would load.
    const chain = ancestors(parent);
    const nearest = chain.find((folder) => placed.has(`${folder}node_modules/${edge.dependency}`));
    const found = nearest === undefined ? undefined : `${nearest}node_modules/${edge.dependency}`;
    if (found !== undefined && placed.get(found)?.version === locked.version) {
      resolved.push({ from, dependency: edge.dependency, to: found, optional: edge.optional });
      return;
    }
    // As high as it can go: just below the conflict on the parent's path, or at the top when there is none,
    // and lower, down to the parent itself, while that would change what a package already placed loads.
    // At the parent nothing is shadowed: nothing beneath it has been resolved before its own edges.
    const highest = nearest === undefined ? chain.length - 1 : chain.indexOf(nearest) - 1;
    const candidates = chain.slice(0, highest + 1).reverse();
    const folder = candidates.find((candidate) => !shadows(candidate, edge.dependency, locked.version)) ?? parent;
    const path = `${folder}node_modules/${edge.dependency}`;
    placed.set(path, locked);
    resolved.push({ from, dependency: edge.dependency, to: path, optional: edge.optional });
    queue.push({ path, key: edge.key });
  };
  for (const edge of rootEdges) place("", edge);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const locked = read(next.key);
    const parent = `${next.path}/`;
    for (const [dependency, key] of locked.dependencies) place(parent, { dependency, key, optional: false });
    for (const [dependency, key] of locked.optionalDependencies) place(parent, { dependency, key, optional: true });
  }
  // A package is optional unless a chain of required edges reaches it from the importer, which is known only
  // once every edge is resolved: one reached first through an optional edge may be required by a later one.
  const required = new Set<string>();
  const reach = [""];
  for (let from = reach.pop(); from !== undefined; from = reach.pop()) {
    for (const edge of resolved) {
      if (edge.from !== from || edge.optional || required.has(edge.to)) continue;
      required.add(edge.to);
      reach.push(edge.to);
    }
  }

  const entries = [...placed.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    name: given.name,
    version: given.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: given.name, version: given.version, dependencies: given.dependencies },
      ...Object.fromEntries(entries.map(([path, locked]) => [path, entryFor(locked, !required.has(path))])),
    },
  };
}

function entryFor(locked: Locked, optional: boolean): Entry {
  const versions = (edges: Locked["dependencies"]) =>
    Object.fromEntries(
      edges.map(([dependency, key]) => [dependency, key.slice(dependency.length + 1).split("(")[0] ?? ""]),
    );
  return {
    version: locked.version,
    resolved: `${REGISTRY}/${locked.name}/-/${locked.name.split("/").at(-1)}-${locked.version}.tgz`,
    integrity: locked.integrity,
    ...(optional ? { optional: true } : {}),
    ...locked.platform,
    ...(locked.bin === undefined ? {} : { bin: locked.bin }),
    ...(locked.dependencies.length > 0 ? { dependencies: versions(locked.dependencies) } : {}),
    ...(locked.optionalDependencies.length > 0 ? { optionalDependencies: versions(locked.optionalDependencies) } : {}),
  };
}

/** The folders a package at `parent` looks in, nearest first, each ending in a slash or empty for the top. */
function ancestors(parent: string): readonly string[] {
  const folders: string[] = [];
  let at = parent;
  while (at !== "") {
    folders.push(at);
    const cut = at.slice(0, -1).lastIndexOf("node_modules/");
    at = cut === -1 ? "" : at.slice(0, cut);
  }
  folders.push("");
  return folders;
}

function record(value: unknown, what: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  return Object.fromEntries(Object.entries(value));
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new Error(`${what} is not a string`);
  return value;
}

function strings(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new Error(`${what} is not a list of strings`);
  return value.map((item) => String(item));
}
