import { z } from "zod";
import type { Id, IdConstructor, IdError } from "../id/id.ts";
import { err, ok, type Result } from "../result/result.ts";
import {
  type PositionKey,
  type PositionName,
  positionKey,
  positionName,
  positionSegments,
  type RoleName,
  roleName,
  type TeamPath,
  type TopologyName,
  teamName,
  teamPath,
  topologyName,
} from "./topology-names.ts";

// A topology file arrives as a parsed JSON value: the CLI reads the YAML, and
// the core never does. Normalising it gives the document every later step
// records and reads: teams by path, positions by key, in an order that does not
// depend on the order of keys in the file.
//
// Two checks share the work. The schema checks every value: its type, the keys
// an object may hold, a count's range, a name given as a value. The survey
// checks every key and what spans entries: a team's or a position's name, two
// entries that give the same key, the depth of the tree and the totals. Both
// run on every document, so a document with several faults reports all of
// them, with two exceptions. A tree deeper than the bound: the survey stops
// there and the schema does not run, since parsing it could exhaust the stack.
// And the value under a key named `__proto__`: Zod skips it, and the survey
// reports the key as an invalid name, so the document is refused all the same
// and the value's faults show once the key is renamed.

/** The most positions one entry's `count` may give. The least is 1. */
export const POSITION_COUNT_MAX = 100;
/** The deepest a team may sit: a team at the root is at depth 1. */
export const TEAM_DEPTH_MAX = 8;
/** The most teams in one topology. */
export const TEAMS_MAX = 200;
/** The most positions in one topology, counting each numbered position. */
export const POSITIONS_MAX = 1000;

/** A team, with the team above it. A team at the root has no parent. */
export type NormalisedTeam = { readonly path: TeamPath; readonly parent?: TeamPath };

/** One position: its key, the team it sits in, its entry's name and its role. */
export type NormalisedPosition = {
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly name: PositionName;
  readonly role: RoleName;
};

/**
 * A topology document as every later step records and reads it. Plain JSON, so
 * it can be an event payload. Teams are sorted by path and positions by key,
 * comparing UTF-16 code units, so a parent comes before the teams below it.
 */
export type NormalisedTopology = {
  readonly topology: TopologyName;
  readonly teams: readonly NormalisedTeam[];
  readonly positions: readonly NormalisedPosition[];
};

export type TopologyIssueCode =
  /** The value should be an object: the document, a map of teams, a team or a position. */
  | "not_object"
  /** The value should be a string: the topology's name or a role. */
  | "not_string"
  /** A count should be an integer. */
  | "not_integer"
  /** A required key is absent: `topology` or `teams` in the document, `role` in a position. */
  | "key_missing"
  /** A key this version does not accept, including the reserved `quota` in a team. */
  | "key_unknown"
  /** A topology, team, position or role name that does not follow the id syntax. */
  | "name_invalid"
  /** A count below 1 or above {@link POSITION_COUNT_MAX}. */
  | "count_out_of_range"
  /** An entry that gives a position key another entry gives, or that is a sub-team's path. */
  | "key_duplicate"
  /** A team deeper than {@link TEAM_DEPTH_MAX}. Nothing below it is checked. */
  | "depth_exceeded"
  /** More than {@link TEAMS_MAX} teams. */
  | "teams_too_many"
  /** More than {@link POSITIONS_MAX} positions. */
  | "positions_too_many";

/**
 * One fault in a document, and where it is: the keys from the document's root
 * down to the offending value. A number in the path is an index in a list.
 */
export type TopologyIssue = { readonly code: TopologyIssueCode; readonly path: readonly (string | number)[] };

/** A document that cannot be normalised, with every fault found, sorted by path. */
export type TopologyInvalid = {
  readonly code: "topology_invalid";
  readonly issues: readonly [TopologyIssue, ...TopologyIssue[]];
};

/** A position entry as the file gives it, its role already parsed. */
export type PositionFile = { readonly role: RoleName; readonly count?: number | undefined };

/** A team as the file gives it, with its sub-teams and its positions apart. */
export type TeamFile = {
  readonly teams: Readonly<Record<string, TeamFile>>;
  readonly positions: Readonly<Record<string, PositionFile>>;
};

/** The parsed file. Its keys are not yet checked as names: the survey checks those. */
export type TopologyFile = { readonly topology: TopologyName; readonly teams: Readonly<Record<string, TeamFile>> };

/** Keys inside a team that never name a position. `quota` is refused until wake gives it a meaning. */
const RESERVED_IN_TEAM: ReadonlySet<string> = new Set(["teams", "quota"]);

function idValue<Kind extends string>(make: IdConstructor<Kind>): z.ZodType<Id<Kind>, string> {
  return z.string().transform((input, context) => {
    const made = make(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
}

const positionFile: z.ZodType<PositionFile> = z.strictObject({
  role: idValue(roleName),
  count: z.int().min(1).max(POSITION_COUNT_MAX).optional(),
});

// Every key of a team other than `teams` and `quota` is a position, so the
// team is a loose object whose other keys must each be a position entry.
const teamFile: z.ZodType<TeamFile> = z
  .object({
    get teams(): z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodType<TeamFile>>> {
      return z.record(z.string(), teamFile).optional();
    },
    quota: z.never().optional(),
  })
  .catchall(positionFile)
  .transform(({ teams, quota: _reserved, ...positions }) => ({ teams: teams ?? {}, positions }));

/**
 * The schema for a topology file's parsed form. Every object in it is strict:
 * an unknown key is an issue, never dropped. `templates`, `template`, `quota`
 * and `accept` are refused until the packages that give them a meaning add
 * them; `roles` arrives with the grant set.
 */
export const topologyFile: z.ZodType<TopologyFile> = z.strictObject({
  topology: idValue(topologyName),
  teams: z.record(z.string(), teamFile),
});

/**
 * Turns a topology file's parsed form into the normalised document, or returns
 * `topology_invalid` with every fault found. Pure: the same value always gives
 * the same result.
 */
export function normaliseTopology(value: unknown): Result<NormalisedTopology, TopologyInvalid> {
  const survey = surveyDocument(value);
  const found = [...survey.issues, ...totals(survey)];
  // The survey stops at the depth bound and the schema does not. Parsing a
  // document deeper than the bound could exhaust the stack.
  if (survey.issues.some((issue) => issue.code === "depth_exceeded")) return invalid(found);
  const parsed = topologyFile.safeParse(value, { reportInput: true });
  const issues = parsed.success ? found : [...found, ...parsed.error.issues.flatMap(fromSchema)];
  if (issues.length > 0) return invalid(issues);
  if (!parsed.success) throw new Error("The topology schema refused a document without an issue");
  return ok(build(parsed.data));
}

function invalid(issues: readonly TopologyIssue[]): Result<never, TopologyInvalid> {
  const [first, ...rest] = sortedIssues(issues);
  if (first === undefined) throw new Error("A topology document was refused without an issue");
  return err({ code: "topology_invalid", issues: [first, ...rest] });
}

function build(file: TopologyFile): NormalisedTopology {
  const teams: NormalisedTeam[] = [];
  const positions: NormalisedPosition[] = [];
  const visit = (children: Readonly<Record<string, TeamFile>>, parent: TeamPath | undefined): void => {
    for (const [key, team] of Object.entries(children)) {
      const path = teamPath(parent, surveyed(teamName(key)));
      teams.push(parent === undefined ? { path } : { path, parent });
      for (const [entry, position] of Object.entries(team.positions)) {
        const name = surveyed(positionName(entry));
        for (const segment of positionSegments(name, position.count)) {
          positions.push({ key: positionKey(path, segment), team: path, name, role: position.role });
        }
      }
      visit(team.teams, path);
    }
  };
  visit(file.teams, undefined);
  return {
    topology: file.topology,
    teams: teams.sort((a, b) => compareText(a.path, b.path)),
    positions: positions.sort((a, b) => compareText(a.key, b.key)),
  };
}

// The survey refused every key that is not a name, so a name here always parses.
function surveyed<T>(made: Result<T, IdError>): T {
  if (!made.ok) throw new Error(`A name the survey passed does not parse: ${made.error.code}`);
  return made.value;
}

type Path = readonly (string | number)[];

/** What the survey found: its issues, and the teams and positions it counted. */
type Survey = { readonly issues: readonly TopologyIssue[]; readonly teams: number; readonly positions: number };

const NOTHING: Survey = { issues: [], teams: 0, positions: 0 };

// One copy of the issues per level of the tree, not one per sibling, so a
// document with many faults in one team is not quadratic to survey.
function sum(surveys: readonly Survey[]): Survey {
  return {
    issues: surveys.flatMap((survey) => survey.issues),
    teams: surveys.reduce((total, survey) => total + survey.teams, 0),
    positions: surveys.reduce((total, survey) => total + survey.positions, 0),
  };
}

// The survey reads the value as the schema will, skipping anything of the
// wrong type: the schema reports that.
function surveyDocument(value: unknown): Survey {
  if (!isMap(value)) return NOTHING;
  return surveyTeams(property(value, "teams"), ["teams"], 1);
}

function surveyTeams(value: unknown, at: Path, depth: number): Survey {
  if (!isMap(value)) return NOTHING;
  return sum(keys(value).map((name) => surveyTeam(name, property(value, name), [...at, name], depth)));
}

function surveyTeam(name: string, value: unknown, at: Path, depth: number): Survey {
  if (depth > TEAM_DEPTH_MAX) return { ...NOTHING, issues: [{ code: "depth_exceeded", path: at }] };
  const own: Survey = { issues: teamName(name).ok ? [] : [{ code: "name_invalid", path: at }], teams: 1, positions: 0 };
  if (!isMap(value)) return own;
  const teams = property(value, "teams");
  return sum([own, surveyPositions(value, at), surveyTeams(teams, [...at, "teams"], depth + 1)]);
}

function surveyPositions(team: object, at: Path): Survey {
  const teams = property(team, "teams");
  // A position's segment may not be a sub-team's name, so a key and a team's
  // path are never the same string.
  const taken = new Set<string>(isMap(teams) ? keys(teams) : []);
  const issues: TopologyIssue[] = [];
  let positions = 0;
  for (const entry of keys(team)) {
    if (RESERVED_IN_TEAM.has(entry)) continue;
    const path = [...at, entry];
    const name = positionName(entry);
    if (!name.ok) issues.push({ code: "name_invalid", path });
    const count = countOf(property(team, entry));
    if (count === "not_countable") continue;
    positions += count ?? 1;
    if (!name.ok) continue;
    const segments = positionSegments(name.value, count);
    if (segments.some((segment) => taken.has(segment))) issues.push({ code: "key_duplicate", path });
    for (const segment of segments) taken.add(segment);
  }
  return { issues, teams: 0, positions };
}

/** An entry's count as the schema accepts it, absent, or not countable when the schema refuses it. */
function countOf(entry: unknown): number | undefined | "not_countable" {
  if (!isMap(entry)) return "not_countable";
  if (!Object.hasOwn(entry, "count")) return undefined;
  const count = property(entry, "count");
  if (!Number.isSafeInteger(count) || typeof count !== "number") return "not_countable";
  return count >= 1 && count <= POSITION_COUNT_MAX ? count : "not_countable";
}

function totals(survey: Survey): readonly TopologyIssue[] {
  return [
    ...(survey.teams > TEAMS_MAX ? [{ code: "teams_too_many", path: ["teams"] } as const] : []),
    ...(survey.positions > POSITIONS_MAX ? [{ code: "positions_too_many", path: ["teams"] } as const] : []),
  ];
}

function isMap(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Own keys in code-unit order, so the survey's findings do not depend on the file's key order. */
function keys(value: object): readonly string[] {
  return Object.keys(value).sort(compareText);
}

// An own `__proto__` key, which JSON.parse makes, is read as itself.
function property(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

function fromSchema(issue: z.core.$ZodIssue): readonly TopologyIssue[] {
  const path = issue.path.map((segment) => {
    if (typeof segment === "symbol") throw new Error("A topology document's schema reported a symbol key");
    return segment;
  });
  switch (issue.code) {
    case "unrecognized_keys":
      return issue.keys.map((key) => ({ code: "key_unknown", path: [...path, key] }));
    case "invalid_type":
      // `quota` is declared as never, so that a team does not read it as a position.
      if (issue.expected === "never") return [{ code: "key_unknown", path }];
      if (issue.input === undefined) return [{ code: "key_missing", path }];
      return [{ code: typeCode(issue.expected), path }];
    case "too_small":
    case "too_big":
      return [{ code: "count_out_of_range", path }];
    case "custom":
      return [{ code: "name_invalid", path }];
    default:
      throw new Error(`A topology document's schema reported an unexpected ${issue.code} at ${path.join(".")}`);
  }
}

function typeCode(expected: string): TopologyIssueCode {
  switch (expected) {
    case "object":
    case "record":
      return "not_object";
    case "string":
      return "not_string";
    case "int":
    case "number":
      return "not_integer";
    default:
      throw new Error(`A topology document's schema expected an unexpected type: ${expected}`);
  }
}

/** Sorted by path, then by code, with repeats removed: one fault can raise two of the schema's issues. */
function sortedIssues(issues: readonly TopologyIssue[]): readonly TopologyIssue[] {
  const sorted = [...issues].sort(compareIssues);
  return sorted.filter((issue, index) => {
    const previous = sorted[index - 1];
    return previous === undefined || compareIssues(previous, issue) !== 0;
  });
}

function compareIssues(a: TopologyIssue, b: TopologyIssue): number {
  return comparePaths(a.path, b.path) || compareText(a.code, b.code);
}

function comparePaths(a: Path, b: Path): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = compareSegments(a[index], b[index]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

// An index sorts before a key, and indexes by number.
function compareSegments(a: string | number | undefined, b: string | number | undefined): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  return compareText(a ?? "", b ?? "");
}

// Code-unit order, which unlike localeCompare is the same on every host.
function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
