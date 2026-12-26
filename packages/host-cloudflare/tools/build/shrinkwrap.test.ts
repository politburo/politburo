import { describe, expect, it } from "vitest";
import { shrinkwrapFrom } from "./shrinkwrap.ts";

// The shrinkwrap from a lockfile of the test's own, small enough that each
// rule of npm's layout shows: a package at the top unless another version is
// on its path, an optional package and its tree marked, an optional peer left
// out, and a command map taken from the package's manifest.

const LOCKFILE = `lockfileVersion: '9.0'

importers:
  packages/host:
    devDependencies:
      tool:
        specifier: 2.0.0
        version: 2.0.0(peer-optional@1.0.0)
      unrelated:
        specifier: 1.0.0
        version: 1.0.0

packages:
  tool@2.0.0:
    resolution: {integrity: sha512-tool}
    hasBin: true
    peerDependencies:
      peer-optional: ^1.0.0
    peerDependenciesMeta:
      peer-optional:
        optional: true
  shared@1.0.0:
    resolution: {integrity: sha512-shared1}
  shared@2.0.0:
    resolution: {integrity: sha512-shared2}
  middle@1.0.0:
    resolution: {integrity: sha512-middle}
  native@1.0.0:
    resolution: {integrity: sha512-native}
    os: [linux]
    cpu: [x64]
    libc: [glibc]
  peer-optional@1.0.0:
    resolution: {integrity: sha512-peer}
  '@scope/leaf@3.0.0':
    resolution: {integrity: sha512-leaf}
  unrelated@1.0.0:
    resolution: {integrity: sha512-unrelated}

snapshots:
  tool@2.0.0(peer-optional@1.0.0):
    dependencies:
      shared: 2.0.0
      middle: 1.0.0
      peer-optional: 1.0.0
    optionalDependencies:
      native: 1.0.0
  shared@1.0.0: {}
  shared@2.0.0: {}
  middle@1.0.0:
    dependencies:
      shared: 1.0.0
      '@scope/leaf': 3.0.0
  native@1.0.0:
    dependencies:
      '@scope/leaf': 3.0.0
  peer-optional@1.0.0: {}
  '@scope/leaf@3.0.0': {}
  unrelated@1.0.0: {}
`;

const wrap = (overrides: Partial<Parameters<typeof shrinkwrapFrom>[0]> = {}) =>
  shrinkwrapFrom({
    lockfile: LOCKFILE,
    importer: "packages/host",
    name: "@politburo/host",
    version: "1.2.0",
    dependencies: { tool: "2.0.0" },
    binOf: (name, version) => ({ [name]: `bin/${name}-${version}.js` }),
    ...overrides,
  });

describe("the shrinkwrap", () => {
  it("lays the tree out as npm would, from the lockfile's own versions and integrity", () => {
    expect(wrap()).toEqual({
      name: "@politburo/host",
      version: "1.2.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "@politburo/host", version: "1.2.0", dependencies: { tool: "2.0.0" } },
        "node_modules/@scope/leaf": {
          version: "3.0.0",
          resolved: "https://registry.npmjs.org/@scope/leaf/-/leaf-3.0.0.tgz",
          integrity: "sha512-leaf",
        },
        "node_modules/middle": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/middle/-/middle-1.0.0.tgz",
          integrity: "sha512-middle",
          dependencies: { shared: "1.0.0", "@scope/leaf": "3.0.0" },
        },
        // The other version of a package on the path goes beneath the package that needs it.
        "node_modules/middle/node_modules/shared": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/shared/-/shared-1.0.0.tgz",
          integrity: "sha512-shared1",
        },
        "node_modules/native": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/native/-/native-1.0.0.tgz",
          integrity: "sha512-native",
          optional: true,
          os: ["linux"],
          cpu: ["x64"],
          libc: ["glibc"],
          dependencies: { "@scope/leaf": "3.0.0" },
        },
        "node_modules/shared": {
          version: "2.0.0",
          resolved: "https://registry.npmjs.org/shared/-/shared-2.0.0.tgz",
          integrity: "sha512-shared2",
        },
        // An optional peer npm would not install is left out, and so is a dependency the package does not declare.
        "node_modules/tool": {
          version: "2.0.0",
          resolved: "https://registry.npmjs.org/tool/-/tool-2.0.0.tgz",
          integrity: "sha512-tool",
          bin: { tool: "bin/tool-2.0.0.js" },
          dependencies: { shared: "2.0.0", middle: "1.0.0" },
          optionalDependencies: { native: "1.0.0" },
        },
      },
    });
  });

  it("marks a package optional only when nothing requires it, whichever reaches it first", () => {
    // @scope/leaf is reached through native, which is optional, and through middle, which is not.
    const leaf = Reflect.get(Object(wrap().packages), "node_modules/@scope/leaf");
    expect(Object.hasOwn(Object(leaf), "optional")).toBe(false);
    const alone = LOCKFILE.replace("      shared: 1.0.0\n      '@scope/leaf': 3.0.0", "      shared: 1.0.0");
    expect(Reflect.get(Object(wrap({ lockfile: alone }).packages), "node_modules/@scope/leaf")).toMatchObject({
      optional: true,
    });
  });

  it("never nests a version where it would take the place of one a package there already resolved", () => {
    // a takes dep 1.0.0 from the top; b 2.0.0, beneath a, needs dep 2.0.0. Beneath a, dep 2.0.0 would be what a
    // loads, so it goes beneath b.
    const lockfile = `lockfileVersion: '9.0'

importers:
  packages/host:
    devDependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0
      b:
        specifier: 1.0.0
        version: 1.0.0
      dep:
        specifier: 1.0.0
        version: 1.0.0

packages:
  a@1.0.0:
    resolution: {integrity: sha512-a}
  b@1.0.0:
    resolution: {integrity: sha512-b1}
  b@2.0.0:
    resolution: {integrity: sha512-b2}
  dep@1.0.0:
    resolution: {integrity: sha512-dep1}
  dep@2.0.0:
    resolution: {integrity: sha512-dep2}

snapshots:
  a@1.0.0:
    dependencies:
      b: 2.0.0
      dep: 1.0.0
  b@1.0.0: {}
  b@2.0.0:
    dependencies:
      dep: 2.0.0
  dep@1.0.0: {}
  dep@2.0.0: {}
`;
    const packages = Object(wrap({ lockfile, dependencies: { a: "1.0.0", b: "1.0.0", dep: "1.0.0" } }).packages);
    expect(Object.keys(packages).sort()).toEqual([
      "",
      "node_modules/a",
      "node_modules/a/node_modules/b",
      "node_modules/a/node_modules/b/node_modules/dep",
      "node_modules/b",
      "node_modules/dep",
    ]);
    expect(packages["node_modules/a/node_modules/b/node_modules/dep"]).toMatchObject({ version: "2.0.0" });
    expect(packages["node_modules/dep"]).toMatchObject({ version: "1.0.0" });
  });

  it("marks nothing optional beneath a package something requires, though an optional edge reached it first", () => {
    // tool reaches p first as optional and m second; m requires p, so p's own dependency q is required too.
    const lockfile = `lockfileVersion: '9.0'

importers:
  packages/host:
    devDependencies:
      tool:
        specifier: 1.0.0
        version: 1.0.0

packages:
  tool@1.0.0:
    resolution: {integrity: sha512-tool}
  m@1.0.0:
    resolution: {integrity: sha512-m}
  p@1.0.0:
    resolution: {integrity: sha512-p}
  q@1.0.0:
    resolution: {integrity: sha512-q}

snapshots:
  tool@1.0.0:
    dependencies:
      m: 1.0.0
    optionalDependencies:
      p: 1.0.0
  m@1.0.0:
    dependencies:
      p: 1.0.0
  p@1.0.0:
    dependencies:
      q: 1.0.0
  q@1.0.0: {}
`;
    const packages = Object(wrap({ lockfile, dependencies: { tool: "1.0.0" } }).packages);
    for (const path of ["node_modules/m", "node_modules/p", "node_modules/q"]) {
      expect(packages[path], path).toBeDefined();
      expect(Object.hasOwn(Object(packages[path]), "optional"), path).toBe(false);
    }
  });

  it("asks for a command map only for a package the lockfile says has one", () => {
    const asked: string[] = [];
    wrap({
      binOf: (name, version) => {
        asked.push(`${name}@${version}`);
        return {};
      },
    });
    expect(asked).toEqual(["tool@2.0.0"]);
  });

  it("refuses a dependency the importer declares at another version, and a lockfile of another format", () => {
    expect(() => wrap({ dependencies: { tool: "2.0.1" } })).toThrow("packages/host declares tool 2.0.0, not 2.0.1");
    expect(() => wrap({ dependencies: { absent: "1.0.0" } })).toThrow("the importer's absent is not an object");
    expect(() => wrap({ lockfile: LOCKFILE.replace("'9.0'", "'6.0'") })).toThrow(
      "pnpm-lock.yaml is version 6.0, not 9.0",
    );
  });
});
