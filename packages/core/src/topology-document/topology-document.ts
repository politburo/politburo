import { z } from "zod";
import type { Id, IdConstructor, IdError } from "../id/id.ts";
import { err, ok, type Result } from "../result/result.ts";
import {
  type GroupKey,
  type PositionKey,
  type PositionName,
  parseGroupKey,
  parsePositionKey,
  parseTeamPath,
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
import {
  BUILT_IN_ROLES,
  GRANT_KINDS,
  GRANT_SCOPES,
  type GrantKind,
  type GrantScope,
  type NormalisedRole,
  type RoleGrant,
} from "./topology-roles.ts";

// A topology file arrives as a parsed JSON value: the CLI reads the YAML, and
// the core never does. Normalising it gives the document every later step
// records and reads: teams by path, positions by key and roles by name, in an
// order that does not depend on the order of keys in the file.
//
// Two checks share the work. The schema checks every value: its type, the keys
// an object may hold, a count's range, a name, a grant's kind or scope given
// as a value. The survey checks every key and what spans entries: a team's,
// a position's or a role's name, two entries that give the same key, a role
// named that is neither declared nor built in, the depth of the tree, the
// length of a role's lists and the totals. Both run on every document, so a
// document with several faults reports all of them, with two exceptions. A
// tree deeper than the bound: the survey stops there and the schema does not
// run, since parsing it could exhaust the stack. And the value under a key
// named `__proto__`: Zod skips it, and the survey reports the key as an
// invalid name, so the document is refused all the same and the value's
// faults show once the key is renamed.

/** The most places an entry's `count` or `up_to` may give. The least is 1. */
export const POSITION_COUNT_MAX = 100;
/** The deepest a team may sit: a team at the root is at depth 1. */
export const TEAM_DEPTH_MAX = 8;
/** The most teams in one topology. */
export const TEAMS_MAX = 200;
/** The most positions in one topology, counting each numbered position and each group's ceiling. */
export const POSITIONS_MAX = 1000;
/** The most roles a file may declare under `roles`. A built-in role it does not declare does not count. */
export const ROLES_MAX = 50;
/** The most grants one role may hold. The least is none. */
export const ROLE_GRANTS_MAX = 20;
/** The most role names in one grant's `to`. The least is 1: a grant for every role leaves `to` out. */
export const GRANT_TO_MAX = 20;

/**
 * The send limits a topology may set, by the names its file gives them, which
 * a document records as given (#381, step 3, the lead's ruling of 27 Dec
 * 2026). Each is a bound of the send's limits, to which the send maps it. The
 * minute's limit is fixed, so no topology sets it.
 */
export const LIMIT_NAMES = [
  "pair_per_hour",
  "pair_per_day",
  "sender_per_hour",
  "sender_per_day",
  "mail_not_taken",
] as const;

/** One of {@link LIMIT_NAMES}. */
export type LimitName = (typeof LIMIT_NAMES)[number];

/** A limit's value: a whole number of one or more, or `none` for no limit at all. */
export type LimitValue = number | "none";

/** The limits one place in a document sets, each only where the file gives it, in {@link LIMIT_NAMES}' order. */
export type Limits = { readonly [Name in LimitName]?: LimitValue };

/** The limits a team sets, by its path. */
export type TeamLimits = { readonly team: TeamPath; readonly limits: Limits };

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
 * it can be an event payload. Teams are sorted by path, positions by key and
 * roles by name, comparing UTF-16 code units, so a parent comes before the
 * teams below it. The roles are every role the file declares and each built-in
 * role it names without declaring, so every role named in the document is
 * defined in it.
 */
export type NormalisedTopology = {
  readonly topology: TopologyName;
  readonly teams: readonly NormalisedTeam[];
  readonly positions: readonly NormalisedPosition[];
  readonly roles: readonly NormalisedRole[];
  /** The limits the file's top level sets. Absent when it sets none. */
  readonly limits?: Limits;
  /**
   * The limits each team sets, in the order of `teams`, for the teams that
   * set any. Absent when none does. Kept apart from `teams`, so a change to a
   * team's limits never reads as a change to the teams, which feed a charter.
   */
  readonly teamLimits?: readonly TeamLimits[];
};

export type TopologyIssueCode =
  /** The value should be an object: the document, a map of teams or roles, a team, a position, a role or a grant. */
  | "not_object"
  /** The value should be a list: a role's grants or a grant's `to`. */
  | "not_list"
  /** The value should be a string: the topology's name, a role, a grant's kind or scope. */
  | "not_string"
  /** A count should be an integer. */
  | "not_integer"
  /** A required key is absent: `topology` or `teams` in the document, `role` in a position, `grants` in a role, `may` or `over` in a grant. */
  | "key_missing"
  /** A key this version does not accept, including the reserved `quota` in a team. */
  | "key_unknown"
  /** A topology, team, position or role name that does not follow the id syntax. */
  | "name_invalid"
  /** A role named by a position or in a grant's `to` that the file does not declare and is not built in. */
  | "role_unknown"
  /** A grant's `may` that is not `message`, `direct` or `read_threads`. */
  | "kind_unknown"
  /** A grant's `over` that is not `team`, `subtree`, `parent` or `topology`. */
  | "scope_unknown"
  /** A count below 1 or above {@link POSITION_COUNT_MAX}. */
  | "count_out_of_range"
  /** A group cannot also supply numbered positions. */
  | "count_with_up_to"
  /** An entry that gives a position key another entry gives, or that is a sub-team's path. */
  | "key_duplicate"
  /** A team deeper than {@link TEAM_DEPTH_MAX}. Nothing below it is checked. */
  | "depth_exceeded"
  /** More than {@link TEAMS_MAX} teams. */
  | "teams_too_many"
  /** More than {@link POSITIONS_MAX} positions. */
  | "positions_too_many"
  /** More than {@link ROLES_MAX} roles declared under `roles`. */
  | "roles_too_many"
  /** More than {@link ROLE_GRANTS_MAX} grants in one role. */
  | "grants_too_many"
  /** A grant's `to` with no role name, or more than {@link GRANT_TO_MAX}. */
  | "recipient_roles_out_of_range"
  /** A limit's value that is neither a whole number of one or more nor `none`. */
  | "limit_invalid"
  /** `sender_per_minute` in `limits`: the minute's limit is fixed, and no topology sets it. */
  | "limit_fixed"
  /**
   * A position named `limits`, a word a team keeps for its own limits since
   * #381's step 3: an entry there with a `role` key, which only a position has.
   */
  | "key_reserved";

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
export type PositionFile = {
  readonly role: RoleName;
  readonly count?: number | undefined;
  readonly up_to?: number | undefined;
};

/** The limits one place in the file gives, each value already checked. */
export type LimitsFile = { readonly [Name in LimitName]?: LimitValue | undefined };

/** A team as the file gives it, with its sub-teams, its positions and its limits apart. */
export type TeamFile = {
  readonly teams: Readonly<Record<string, TeamFile>>;
  readonly positions: Readonly<Record<string, PositionFile>>;
  readonly limits?: LimitsFile | undefined;
};

/** A grant as the file gives it. */
export type RoleGrantFile = {
  readonly may: GrantKind;
  readonly over: GrantScope;
  readonly to?: readonly RoleName[] | undefined;
};

/** A role as the file gives it. */
export type RoleFile = { readonly grants: readonly RoleGrantFile[] };

/** The parsed file. Its keys are not yet checked as names: the survey checks those. */
export type TopologyFile = {
  readonly topology: TopologyName;
  readonly teams: Readonly<Record<string, TeamFile>>;
  readonly roles?: Readonly<Record<string, RoleFile>> | undefined;
  readonly limits?: LimitsFile | undefined;
};

/**
 * Keys inside a team that never name a position. `quota` is refused until
 * wake gives it a meaning, and `limits` holds the team's limits (#381).
 */
const RESERVED_IN_TEAM: ReadonlySet<string> = new Set(["teams", "quota", "limits"]);

/** The issue codes a value of the schema's own making reports. */
type ValueCode = "name_invalid" | "kind_unknown" | "scope_unknown" | "limit_invalid" | "limit_fixed" | "key_reserved";
const VALUE_CODES: readonly ValueCode[] = [
  "name_invalid",
  "kind_unknown",
  "scope_unknown",
  "limit_invalid",
  "limit_fixed",
  "key_reserved",
];

function idValue<Kind extends string>(make: IdConstructor<Kind>): z.ZodType<Id<Kind>, string> {
  return z.string().transform((input, context) => {
    const made = make(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code, params: { code: "name_invalid" } });
    return z.NEVER;
  });
}

// A string from a fixed list. Not `z.enum`, whose one issue for a wrong value
// and a wrong type alike would report a number as an unknown kind.
function oneOf<const Value extends string>(values: readonly Value[], code: ValueCode): z.ZodType<Value, string> {
  const listed = (input: string): input is Value => values.some((value) => value === input);
  return z.string().transform((input, context) => {
    if (listed(input)) return input;
    context.issues.push({ code: "custom", input, message: code, params: { code } });
    return z.NEVER;
  });
}

const positionFile: z.ZodType<PositionFile> = z.strictObject({
  role: idValue(roleName),
  count: z.int().min(1).max(POSITION_COUNT_MAX).optional(),
  up_to: z.int().min(1).max(POSITION_COUNT_MAX).optional(),
});

// A limit's value. One issue for every other value, so a string and a number
// below one alike say what a limit takes.
const limitValue: z.ZodType<LimitValue> = z.unknown().transform((input, context) => {
  if (input === "none" || (typeof input === "number" && Number.isSafeInteger(input) && input >= 1)) return input;
  context.issues.push({ code: "custom", input, message: "limit_invalid", params: { code: "limit_invalid" } });
  return z.NEVER;
});

// The minute's limit, which a file may name only to be told it is fixed.
const fixedLimit: z.ZodType<never> = z.unknown().transform((input, context) => {
  context.issues.push({ code: "custom", input, message: "limit_fixed", params: { code: "limit_fixed" } });
  return z.NEVER;
});

const limitsFile: z.ZodType<LimitsFile> = z
  .strictObject({
    pair_per_hour: limitValue.optional(),
    pair_per_day: limitValue.optional(),
    sender_per_hour: limitValue.optional(),
    sender_per_day: limitValue.optional(),
    mail_not_taken: limitValue.optional(),
    sender_per_minute: fixedLimit.optional(),
  })
  .transform(({ sender_per_minute: _fixed, ...limits }) => limits);

// A team's `limits`. An entry there with a `role` is a position named
// `limits`, which a file could hold before the word was reserved, so it is
// refused as one, at the key, rather than as limits with unknown keys.
const teamLimitsFile: z.ZodType<LimitsFile> = z
  .unknown()
  .transform((input, context) => {
    if (!isMap(input) || !Object.hasOwn(input, "role")) return input;
    context.issues.push({ code: "custom", input, message: "key_reserved", params: { code: "key_reserved" } });
    return z.NEVER;
  })
  .pipe(limitsFile);

// Every key of a team other than `teams`, `quota` and `limits` is a position,
// so the team is a loose object whose other keys must each be a position entry.
const teamFile: z.ZodType<TeamFile> = z
  .object({
    get teams(): z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodType<TeamFile>>> {
      return z.record(z.string(), teamFile).optional();
    },
    quota: z.never().optional(),
    limits: teamLimitsFile.optional(),
  })
  .catchall(positionFile)
  .transform(({ teams, quota: _reserved, limits, ...positions }) => ({ teams: teams ?? {}, positions, limits }));

// The lengths of a role's lists are the survey's to check, so a long list
// with a fault in it reports both.
const roleGrantFile: z.ZodType<RoleGrantFile> = z.strictObject({
  may: oneOf(GRANT_KINDS, "kind_unknown"),
  over: oneOf(GRANT_SCOPES, "scope_unknown"),
  to: z.array(idValue(roleName)).optional(),
});

const roleFile: z.ZodType<RoleFile> = z.strictObject({ grants: z.array(roleGrantFile) });

/**
 * The schema for a topology file's parsed form. Every object in it is strict:
 * an unknown key is an issue, never dropped. `templates`, `template`, `quota`
 * and `accept` are refused until the packages that give them a meaning add
 * them.
 */
export const topologyFile: z.ZodType<TopologyFile> = z.strictObject({
  topology: idValue(topologyName),
  teams: z.record(z.string(), teamFile),
  roles: z.record(z.string(), roleFile).optional(),
  limits: limitsFile.optional(),
});

// Every issue code, so a stored `topology_invalid` parses back. A record over
// the union, so the compiler refuses it when a code is missing.
const ISSUE_CODES: Readonly<Record<TopologyIssueCode, TopologyIssueCode>> = {
  not_object: "not_object",
  not_list: "not_list",
  not_string: "not_string",
  not_integer: "not_integer",
  key_missing: "key_missing",
  key_unknown: "key_unknown",
  name_invalid: "name_invalid",
  role_unknown: "role_unknown",
  kind_unknown: "kind_unknown",
  scope_unknown: "scope_unknown",
  count_out_of_range: "count_out_of_range",
  count_with_up_to: "count_with_up_to",
  key_duplicate: "key_duplicate",
  depth_exceeded: "depth_exceeded",
  teams_too_many: "teams_too_many",
  positions_too_many: "positions_too_many",
  roles_too_many: "roles_too_many",
  grants_too_many: "grants_too_many",
  recipient_roles_out_of_range: "recipient_roles_out_of_range",
  limit_invalid: "limit_invalid",
  limit_fixed: "limit_fixed",
  key_reserved: "key_reserved",
};

// The schemas below read back what the core itself recorded: a normalised
// document in an event, or `topology_invalid` as a command's stored outcome.
// They check shape and syntax, not the rules normalising enforced, and are
// strict all the way down, so a key the core did not write fails the load.

/** A string read back through one of the parsers in topology-names.ts, failing with its code. */
function storedValue<T>(parse: (input: string) => Result<T, { readonly code: string }>): z.ZodType<T, string> {
  return z.string().transform((input, context) => {
    const made = parse(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
}

export const storedTopologyName: z.ZodType<TopologyName, string> = storedValue(topologyName);
export const storedRoleName: z.ZodType<RoleName, string> = storedValue(roleName);
export const storedTeamPath: z.ZodType<TeamPath, string> = storedValue(parseTeamPath);
export const storedPositionKey: z.ZodType<PositionKey, string> = storedValue(parsePositionKey);
/** Only a join makes a dotted position key. No file can supply one. */
export const storedNumberedKey: z.ZodType<PositionKey, string> = storedPositionKey.refine(
  (key) => !key.includes("."),
  "a numbered key cannot name a join",
);
export const storedGroupKey: z.ZodType<GroupKey, string> = storedValue(parseGroupKey);
export const storedPositionName: z.ZodType<PositionName, string> = storedValue(positionName);

const storedRoleGrant: z.ZodType<RoleGrant> = z.strictObject({
  may: z.enum(GRANT_KINDS),
  over: z.enum(GRANT_SCOPES),
  to: z.array(storedRoleName).min(1).exactOptional(),
});

const storedLimitValue: z.ZodType<LimitValue> = z.union([z.int().min(1), z.literal("none")]);

// Normalising keeps no empty set of limits, so a stored one names at least one.
const storedLimits: z.ZodType<Limits> = z
  .strictObject({
    pair_per_hour: storedLimitValue.exactOptional(),
    pair_per_day: storedLimitValue.exactOptional(),
    sender_per_hour: storedLimitValue.exactOptional(),
    sender_per_day: storedLimitValue.exactOptional(),
    mail_not_taken: storedLimitValue.exactOptional(),
  })
  .refine((limits) => Object.keys(limits).length > 0, { message: "A stored set of limits names none" });

/**
 * A normalised document as `TopologyApplied` versions 1 to 5 recorded it,
 * before a topology could set limits, so a key for them fails the load.
 */
const beforeLimits = z.strictObject({
  topology: storedTopologyName,
  teams: z.array(z.strictObject({ path: storedTeamPath, parent: storedTeamPath.exactOptional() })),
  positions: z.array(
    z.strictObject({
      key: storedNumberedKey,
      team: storedTeamPath,
      name: storedValue(positionName),
      role: storedRoleName,
    }),
  ),
  roles: z.array(z.strictObject({ name: storedRoleName, grants: z.array(storedRoleGrant) })),
});

export const storedNormalisedTopologyBeforeLimits: z.ZodType<NormalisedTopology> = beforeLimits;

/** Since version 6, a document can set limits on sending. */
const documentWithLimits = beforeLimits.extend({
  limits: storedLimits.exactOptional(),
  teamLimits: z
    .array(z.strictObject({ team: storedTeamPath, limits: storedLimits }))
    .min(1)
    .exactOptional(),
});

const badTeamLimits = "A document's team limits name each of its teams at most once, in path order, and no other team";
export const storedNormalisedTopology: z.ZodType<NormalisedTopology> = documentWithLimits.refine(
  limitsNameItsTeams,
  badTeamLimits,
);

/** A group is one entry of the file. A join, not the file, supplies its positions. */
export type GroupDocument = NormalisedTopology & {
  readonly groups?: readonly {
    readonly key: GroupKey;
    readonly team: TeamPath;
    readonly name: PositionName;
    readonly role: RoleName;
    readonly up_to: number;
  }[];
};

/** A group's file entry as plan and a person's list show it, without any positions. */
export type ListedGroup = { readonly key: GroupKey; readonly role: RoleName; readonly ceiling: number };

export function listedGroups(document: GroupDocument): readonly ListedGroup[] {
  return (document.groups ?? []).map(({ key, role, up_to }) => ({ key, role, ceiling: up_to }));
}

export const storedGroupDocument: z.ZodType<GroupDocument> = documentWithLimits
  .extend({
    groups: z
      .array(
        z.strictObject({
          key: storedGroupKey,
          team: storedTeamPath,
          name: storedPositionName,
          role: storedRoleName,
          up_to: z.int().min(1).max(POSITION_COUNT_MAX),
        }),
      )
      .min(1)
      .exactOptional(),
  })
  .refine(limitsNameItsTeams, badTeamLimits)
  .refine(validGroups, "groups must be distinct entries in key order within the topology's capacity");

function validGroups(document: GroupDocument): boolean {
  const groups = document.groups ?? [];
  const teams = new Set(document.teams.map(({ path }) => path));
  const roles = new Set(document.roles.map(({ name }) => name));
  const entries = new Set(document.positions.flatMap(({ team, name, key }) => [`${team}/${name}`, key]));
  return (
    groups.reduce((count, group) => count + group.up_to, document.positions.length) <= POSITIONS_MAX &&
    groups.every(({ key, team, name, role }, index) => {
      const prior = groups[index - 1];
      return (
        key === `${team}/${name}` &&
        teams.has(team) &&
        roles.has(role) &&
        !entries.has(key) &&
        (prior === undefined || prior.key < key)
      );
    })
  );
}

// As `build` makes them, so a send that looks a team's limits up by its path
// finds one set or none, never two to choose between.
function limitsNameItsTeams(document: NormalisedTopology): boolean {
  const paths = new Set(document.teams.map((team) => team.path));
  const named = (document.teamLimits ?? []).map((each) => each.team);
  return (
    named.every((path) => paths.has(path)) &&
    named.every((path, at) => at === 0 || compareText(named[at - 1] ?? path, path) < 0)
  );
}

/** An issue's code, as a stored or answered refusal gives it. */
export const topologyIssueCode: z.ZodType<TopologyIssueCode> = z.enum(ISSUE_CODES);

const storedIssue: z.ZodType<TopologyIssue> = z.strictObject({
  code: topologyIssueCode,
  path: z.array(z.union([z.string(), z.int().min(0)])),
});

/** `topology_invalid` as a command's outcome stores it. */
export const storedTopologyInvalid: z.ZodType<TopologyInvalid> = z.strictObject({
  code: z.literal("topology_invalid"),
  issues: z.tuple([storedIssue], storedIssue),
});

/**
 * Turns a topology file's parsed form into the normalised document, or returns
 * `topology_invalid` with every fault found. Pure: the same value always gives
 * the same result.
 */
export function normaliseTopology(value: unknown): Result<GroupDocument, TopologyInvalid> {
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

function build(file: TopologyFile): GroupDocument {
  const groups: NonNullable<GroupDocument["groups"]>[number][] = [];
  const teams: NormalisedTeam[] = [];
  const positions: NormalisedPosition[] = [];
  const teamLimits: TeamLimits[] = [];
  const visit = (children: Readonly<Record<string, TeamFile>>, parent: TeamPath | undefined): void => {
    for (const [key, team] of Object.entries(children)) {
      const path = teamPath(parent, surveyed(teamName(key)));
      teams.push(parent === undefined ? { path } : { path, parent });
      const limits = normalisedLimits(team.limits);
      if (limits !== undefined) teamLimits.push({ team: path, limits });
      for (const [entry, position] of Object.entries(team.positions)) {
        const name = surveyed(positionName(entry));
        if (position.up_to !== undefined) {
          const key = parseGroupKey(`${path}/${name}`);
          if (!key.ok) throw new Error("A surveyed group key did not parse");
          groups.push({ key: key.value, team: path, name, role: position.role, up_to: position.up_to });
          continue;
        }
        for (const segment of positionSegments(name, position.count)) {
          positions.push({ key: positionKey(path, segment), team: path, name, role: position.role });
        }
      }
      visit(team.teams, path);
    }
  };
  visit(file.teams, undefined);
  const limits = normalisedLimits(file.limits);
  return {
    topology: file.topology,
    teams: teams.sort((a, b) => compareText(a.path, b.path)),
    positions: positions.sort((a, b) => compareText(a.key, b.key)),
    roles: buildRoles(file.roles ?? {}, [...positions, ...groups]),
    ...(groups.length === 0 ? {} : { groups: groups.sort((a, b) => compareText(a.key, b.key)) }),
    ...(limits === undefined ? {} : { limits }),
    ...(teamLimits.length === 0 ? {} : { teamLimits: teamLimits.sort((a, b) => compareText(a.team, b.team)) }),
  };
}

// The limits a place gives, in one order whatever the file's, or absent when
// it gives none, so an empty `limits` and none at all are the same document.
function normalisedLimits(file: LimitsFile | undefined): Limits | undefined {
  if (file === undefined) return undefined;
  const given = LIMIT_NAMES.flatMap((name) => {
    const value = file[name];
    return value === undefined ? [] : [[name, value] as const];
  });
  return given.length === 0 ? undefined : Object.fromEntries(given);
}

// Every declared role, and each built-in role named by a position or by a
// grant's `to` in a role already taken, so every role named is defined.
function buildRoles(
  declared: Readonly<Record<string, RoleFile>>,
  positions: readonly Pick<NormalisedPosition, "role">[],
): readonly NormalisedRole[] {
  const roles = new Map<string, NormalisedRole>();
  for (const [key, role] of Object.entries(declared)) {
    const name = surveyed(roleName(key));
    roles.set(name, { name, grants: normalisedGrants(role.grants) });
  }
  const named = [...positions.map((position) => position.role), ...[...roles.values()].flatMap(recipientRoles)];
  for (let next = named.pop(); next !== undefined; next = named.pop()) {
    if (roles.has(next)) continue;
    const builtIn = BUILT_IN_ROLES.find((role) => role.name === next);
    if (builtIn === undefined) throw new Error(`A role the survey passed is neither declared nor built in: ${next}`);
    roles.set(next, { name: builtIn.name, grants: normalisedGrants(builtIn.grants) });
    named.push(...recipientRoles(builtIn));
  }
  return [...roles.values()].sort((a, b) => compareText(a.name, b.name));
}

function recipientRoles(role: NormalisedRole): readonly RoleName[] {
  return role.grants.flatMap((grant) => grant.to ?? []);
}

function normalisedGrants(grants: readonly RoleGrantFile[]): readonly RoleGrant[] {
  const normalised = grants.map(({ may, over, to }): RoleGrant => {
    return to === undefined ? { may, over } : { may, over, to: distinctSorted(to) };
  });
  return distinct(normalised.sort(compareRoleGrants), compareRoleGrants);
}

function compareRoleGrants(a: RoleGrant, b: RoleGrant): number {
  return compareText(a.may, b.may) || compareText(a.over, b.over) || compareOptionalLists(a.to, b.to);
}

/** Two lists of text, element by element, a shorter list first when one begins the other. */
export function compareLists(a: readonly string[], b: readonly string[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = compareText(a[index] ?? "", b[index] ?? "");
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/** As {@link compareLists}, an absent list before any list. */
export function compareOptionalLists(a: readonly string[] | undefined, b: readonly string[] | undefined): number {
  if (a === undefined || b === undefined) return (a === undefined ? 0 : 1) - (b === undefined ? 0 : 1);
  return compareLists(a, b);
}

/** A sorted list without the items that compare equal to the one before. */
export function distinct<T>(sorted: readonly T[], compare: (a: T, b: T) => number): readonly T[] {
  return sorted.filter((item, index) => {
    const previous = sorted[index - 1];
    return previous === undefined || compare(previous, item) !== 0;
  });
}

function distinctSorted<T extends string>(values: readonly T[]): readonly T[] {
  return distinct([...values].sort(compareText), compareText);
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

/**
 * The role names a position or a grant's `to` may give: the declared and the
 * built-in. Unchecked when `roles` is not a map of roles, since the schema
 * reports that and every name would otherwise read as unknown.
 */
type KnownRoles = ReadonlySet<string> | "unchecked";

/** Where the survey is in the tree: the path to a value, its team's depth, and the roles it may name. */
type Place = { readonly at: Path; readonly depth: number; readonly roles: KnownRoles };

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
  const roles = surveyRoles(property(value, "roles"));
  const teams = surveyTeams(property(value, "teams"), { at: ["teams"], depth: 1, roles: roles.known });
  return sum([{ ...NOTHING, issues: roles.issues }, teams]);
}

function surveyRoles(value: unknown): { readonly issues: readonly TopologyIssue[]; readonly known: KnownRoles } {
  const builtIn = BUILT_IN_ROLES.map((role) => role.name);
  // Absent, as the schema reads `undefined`: only the built-in roles exist.
  if (value === undefined) return { issues: [], known: new Set(builtIn) };
  if (!isMap(value)) return { issues: [], known: "unchecked" };
  const names = keys(value);
  // A key that is not a name joins the set too, but no name it could be checked against equals it.
  const known = new Set([...builtIn, ...names]);
  const issues: TopologyIssue[] = names.length > ROLES_MAX ? [{ code: "roles_too_many", path: ["roles"] }] : [];
  for (const name of names) {
    if (!roleName(name).ok) issues.push({ code: "name_invalid", path: ["roles", name] });
    issues.push(...surveyRole(property(value, name), ["roles", name], known));
  }
  return { issues, known };
}

function surveyRole(role: unknown, at: Path, known: KnownRoles): readonly TopologyIssue[] {
  if (!isMap(role)) return [];
  const grants = property(role, "grants");
  if (!Array.isArray(grants)) return [];
  const issues: TopologyIssue[] =
    grants.length > ROLE_GRANTS_MAX ? [{ code: "grants_too_many", path: [...at, "grants"] }] : [];
  for (let index = 0; index < grants.length; index += 1) {
    issues.push(...surveyGrant(property(grants, index), [...at, "grants", index], known));
  }
  return issues;
}

function surveyGrant(grant: unknown, at: Path, known: KnownRoles): readonly TopologyIssue[] {
  if (!isMap(grant)) return [];
  const to = property(grant, "to");
  if (!Array.isArray(to)) return [];
  const issues: TopologyIssue[] =
    to.length < 1 || to.length > GRANT_TO_MAX ? [{ code: "recipient_roles_out_of_range", path: [...at, "to"] }] : [];
  for (let index = 0; index < to.length; index += 1) {
    if (isUnknownRole(property(to, index), known)) issues.push({ code: "role_unknown", path: [...at, "to", index] });
  }
  return issues;
}

/** A role name the schema will accept that names no role. Anything the schema refuses is the schema's to report. */
function isUnknownRole(value: unknown, known: KnownRoles): boolean {
  if (known === "unchecked" || typeof value !== "string") return false;
  return roleName(value).ok && !known.has(value);
}

function surveyTeams(value: unknown, place: Place): Survey {
  if (!isMap(value)) return NOTHING;
  return sum(keys(value).map((name) => surveyTeam(name, property(value, name), { ...place, at: [...place.at, name] })));
}

function surveyTeam(name: string, value: unknown, place: Place): Survey {
  if (place.depth > TEAM_DEPTH_MAX) return { ...NOTHING, issues: [{ code: "depth_exceeded", path: place.at }] };
  const own: Survey = {
    issues: teamName(name).ok ? [] : [{ code: "name_invalid", path: place.at }],
    teams: 1,
    positions: 0,
  };
  if (!isMap(value)) return own;
  const teams = property(value, "teams");
  const below: Place = { ...place, at: [...place.at, "teams"], depth: place.depth + 1 };
  return sum([own, surveyPositions(value, place), surveyTeams(teams, below)]);
}

function surveyPositions(team: object, place: Place): Survey {
  const teams = property(team, "teams");
  // A position's segment may not be a sub-team's name, so a key and a team's
  // path are never the same string.
  const taken = new Set<string>(isMap(teams) ? keys(teams) : []);
  const issues: TopologyIssue[] = [];
  let positions = 0;
  for (const entry of keys(team)) {
    if (RESERVED_IN_TEAM.has(entry)) continue;
    const path = [...place.at, entry];
    const name = positionName(entry);
    if (!name.ok) issues.push({ code: "name_invalid", path });
    const value = property(team, entry);
    if (isMap(value) && isUnknownRole(property(value, "role"), place.roles)) {
      issues.push({ code: "role_unknown", path: [...path, "role"] });
    }
    const ceiling = isMap(value) ? property(value, "up_to") : undefined;
    if (ceiling !== undefined && isMap(value) && property(value, "count") !== undefined) {
      issues.push({ code: "count_with_up_to", path });
      continue;
    }
    const count = countOf(value, ceiling === undefined ? "count" : "up_to");
    if (count === "not_countable") continue;
    positions += count ?? 1;
    if (!name.ok) continue;
    const segments = positionSegments(name.value, ceiling === undefined ? count : undefined);
    if (segments.some((segment) => taken.has(segment))) issues.push({ code: "key_duplicate", path });
    for (const segment of segments) taken.add(segment);
  }
  return { issues, teams: 0, positions };
}

/** An entry's count as the schema accepts it, absent, or not countable when the schema refuses it. */
function countOf(entry: unknown, field: "count" | "up_to"): number | undefined | "not_countable" {
  if (!isMap(entry)) return "not_countable";
  const count = property(entry, field);
  // Absent, as the schema reads `undefined`: one position.
  if (count === undefined) return undefined;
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
function property(value: object, key: string | number): unknown {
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
      return [{ code: valueCode(issue.params), path }];
    default:
      throw new Error(`A topology document's schema reported an unexpected ${issue.code} at ${path.join(".")}`);
  }
}

function typeCode(expected: string): TopologyIssueCode {
  switch (expected) {
    case "object":
    case "record":
      return "not_object";
    case "array":
      return "not_list";
    case "string":
      return "not_string";
    case "int":
    case "number":
      return "not_integer";
    default:
      throw new Error(`A topology document's schema expected an unexpected type: ${expected}`);
  }
}

/** The code a value of the schema's own making put in its issue's params. */
function valueCode(params: unknown): ValueCode {
  const code = isMap(params) ? property(params, "code") : undefined;
  const found = VALUE_CODES.find((known) => known === code);
  if (found === undefined) throw new Error("A topology document's schema reported a custom issue without a code");
  return found;
}

/** Sorted by path, then by code, with repeats removed: one fault can raise two of the schema's issues. */
function sortedIssues(issues: readonly TopologyIssue[]): readonly TopologyIssue[] {
  return distinct([...issues].sort(compareIssues), compareIssues);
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

/** Code-unit order, which unlike localeCompare is the same on every host. */
export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
