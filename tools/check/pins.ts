import { readdirSync, readFileSync } from "node:fs";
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
