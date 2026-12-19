import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One problem found by a pin check, with the file it is in. */
export type PinProblem = { readonly file: string; readonly problem: string };

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
/** Minutes. Three days, matching the decision recorded in AGENTS.md. */
const MINIMUM_RELEASE_AGE = 4320;

/** Every dependency is pinned to an exact version; the core declares no workspace package. */
export function checkDependencyPins(root: string, manifests: readonly string[]): readonly PinProblem[] {
  const problems: PinProblem[] = [];
  for (const manifest of manifests) {
    const parsed = parseJson(readFileSync(join(root, manifest), "utf8"));
    if ("problem" in parsed) {
      problems.push({ file: manifest, problem: `is not valid JSON: ${parsed.problem}` });
      continue;
    }
    const json = parsed.value;
    if (typeof json !== "object" || json === null) throw new Error(`${manifest} is not a JSON object`);
    const isCore = manifest === "packages/core/package.json";
    for (const field of DEPENDENCY_FIELDS) {
      const section: unknown = Reflect.get(json, field);
      if (section === undefined) continue;
      if (typeof section !== "object" || section === null) throw new Error(`${manifest}: ${field} is not an object`);
      for (const [name, spec] of Object.entries(section)) {
        if (typeof spec !== "string") throw new Error(`${manifest}: ${field}.${name} is not a string`);
        if (spec === "workspace:*" && !isCore) continue;
        if (!EXACT_VERSION.test(spec)) {
          const why =
            isCore && /^(workspace|link|file|portal):/.test(spec)
              ? "the core may not depend on another package in this workspace, under any name"
              : "not pinned to an exact version";
          problems.push({ file: manifest, problem: `${field}.${name} is "${spec}": ${why}` });
        }
      }
    }
  }
  return problems;
}

// A malformed manifest is a finding to report, not a crash: the check command
// must still run its other steps and print its summary.
function parseJson(text: string): { readonly value: unknown } | { readonly problem: string } {
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

/** pnpm delays brand-new versions by at least the agreed minimum release age. */
export function checkReleaseAge(root: string): readonly PinProblem[] {
  const file = "pnpm-workspace.yaml";
  const match = /^minimumReleaseAge:\s*(\d+)\s*(?:#.*)?$/m.exec(readFileSync(join(root, file), "utf8"));
  const minutes = match?.[1] === undefined ? undefined : Number(match[1]);
  if (minutes === undefined) return [{ file, problem: "minimumReleaseAge is not set" }];
  if (minutes < MINIMUM_RELEASE_AGE)
    return [{ file, problem: `minimumReleaseAge is ${minutes} minutes, below ${MINIMUM_RELEASE_AGE}` }];
  return [];
}

/**
 * Every action a workflow uses is pinned by commit hash. This reads lines, not
 * the YAML structure: it finds a `uses` key in plain, quoted and flow style, but
 * YAML can still spell one it misses (an anchor, a multi-line scalar). The guard
 * that cannot be spelled around is GitHub's own policy requiring actions pinned
 * to a full commit hash, which also refuses before an action runs.
 */
export function checkActionPins(root: string): readonly PinProblem[] {
  const directory = join(root, ".github", "workflows");
  const problems: PinProblem[] = [];
  for (const name of readdirSync(directory).filter((entry) => /\.ya?ml$/.test(entry))) {
    const file = `.github/workflows/${name}`;
    for (const [index, line] of readFileSync(join(directory, name), "utf8").split("\n").entries()) {
      // In YAML a # at the start of a line or after a space begins a comment,
      // so a reference there is not a step GitHub runs.
      const code = line.replace(/(?:^|\s)#.*$/, "");
      const uses = /(?:^|[\s{,-])["']?uses["']?\s*:\s*["']?([^"'\s#,}]+)/.exec(code)?.[1];
      if (uses === undefined || uses.startsWith("./")) continue;
      const ref = uses.split("@")[1];
      if (ref === undefined || !COMMIT_SHA.test(ref)) {
        problems.push({ file, problem: `line ${index + 1}: ${uses} is not pinned by a full commit hash` });
      }
    }
  }
  return problems;
}

const SHRINKWRAP = "packages/cli/npm-shrinkwrap.json";
const REGISTRY = "https://registry.npmjs.org";

/**
 * The CLI's shrinkwrap, which fixes the tree `npx` installs, holds exactly the
 * CLI's runtime dependencies, each at its pin, from the public registry, with
 * the integrity pnpm's lockfile recorded for it: what is published installs
 * the very tarballs this repository tested. It reads the lockfile's lines, not
 * its YAML, and allows only dependencies with none of their own, which is all
 * the CLI has; one with a tree of its own needs this check to follow it first.
 */
export function checkShrinkwrap(root: string): readonly PinProblem[] {
  const file = SHRINKWRAP;
  if (!existsSync(join(root, file))) return [{ file, problem: "is missing" }];
  const parsed = parseJson(readFileSync(join(root, file), "utf8"));
  if ("problem" in parsed) return [{ file, problem: `is not valid JSON: ${parsed.problem}` }];
  const cli = parseJson(readFileSync(join(root, "packages/cli/package.json"), "utf8"));
  if ("problem" in cli) return [{ file: "packages/cli/package.json", problem: `is not valid JSON: ${cli.problem}` }];
  const lockfile = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");

  const declared = Object.entries(objectAt(cli.value, ["dependencies"])).flatMap(([name, spec]) =>
    typeof spec === "string" && spec !== "workspace:*" ? [[name, spec] as const] : [],
  );
  const packages = objectAt(parsed.value, ["packages"]);
  const problems: PinProblem[] = [];
  const rootDependencies = objectAt(packages, ["", "dependencies"]);
  if (JSON.stringify(rootDependencies) !== JSON.stringify(Object.fromEntries(declared))) {
    const problem = `its root dependencies are ${JSON.stringify(rootDependencies)}, not the CLI's ${JSON.stringify(Object.fromEntries(declared))}`;
    problems.push({ file, problem });
  }
  for (const [name, pin] of declared) {
    for (const problem of shrinkwrapEntryProblems({ packages, lockfile, name, pin })) problems.push({ file, problem });
  }
  const expected = new Set(declared.map(([name]) => `node_modules/${name}`));
  for (const key of Object.keys(packages)) {
    if (key !== "" && !expected.has(key)) problems.push({ file, problem: `${key} is not a dependency of the CLI` });
  }
  return problems;
}

/** What is wrong with the shrinkwrap's entry for one of the CLI's dependencies. */
function shrinkwrapEntryProblems(input: {
  readonly packages: Readonly<Record<string, unknown>>;
  readonly lockfile: string;
  readonly name: string;
  readonly pin: string;
}): readonly string[] {
  const { packages, lockfile, name, pin } = input;
  const key = `node_modules/${name}`;
  const entry = packages[key];
  if (typeof entry !== "object" || entry === null) return [`${key} is missing`];
  const problems: string[] = [];
  const version: unknown = Reflect.get(entry, "version");
  const resolved: unknown = Reflect.get(entry, "resolved");
  const integrity: unknown = Reflect.get(entry, "integrity");
  if (version !== pin) problems.push(`${key} is at version ${JSON.stringify(version)}, not the CLI's pin ${pin}`);
  const tarball = `${REGISTRY}/${name}/-/${name.split("/").at(-1)}-${pin}.tgz`;
  if (resolved !== tarball) problems.push(`${key} resolves to ${JSON.stringify(resolved)}, not ${tarball}`);
  const locked = lockedIntegrity(lockfile, name, pin);
  if (locked === "absent") {
    problems.push(`${name}@${pin} is not in pnpm-lock.yaml`);
  } else if (locked === "has_dependencies") {
    problems.push(`${name}@${pin} has dependencies of its own in pnpm-lock.yaml, which this check does not follow`);
  } else if (integrity !== locked) {
    problems.push(`${key} has integrity ${JSON.stringify(integrity)}, not the lockfile's ${locked}`);
  }
  return problems;
}

/** The integrity pnpm's lockfile records for `name@version`, if it has no dependencies of its own. */
function lockedIntegrity(lockfile: string, name: string, version: string): string | "absent" | "has_dependencies" {
  const quoted = `'?${escapeRegExp(`${name}@${version}`)}'?`;
  const integrity = new RegExp(`^  ${quoted}:\\n    resolution: \\{integrity: ([^,}\\s]+)`, "m").exec(lockfile)?.[1];
  if (integrity === undefined) return "absent";
  const leaf = new RegExp(`^  ${quoted}: \\{\\}$`, "m").test(lockfile.slice(lockfile.indexOf("\nsnapshots:")));
  return leaf ? integrity : "has_dependencies";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The object at `path` in `value`, or an empty one where there is none. */
function objectAt(value: unknown, path: readonly string[]): Readonly<Record<string, unknown>> {
  let current: unknown = value;
  for (const key of path) {
    current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
  }
  return typeof current === "object" && current !== null ? Object.fromEntries(Object.entries(current)) : {};
}
