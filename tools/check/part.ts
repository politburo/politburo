// What `node tools/check/check.ts` was asked to run (#530). With no argument it
// runs every step on this machine. CI runs it in parts side by side: `--part
// static` runs every step but the tests, and `--part tests` runs the tests
// alone, passing what follows `--` to Vitest, such as `--shard=2/6`.
// tools/check/parts.ts then shows the parts ran every test file.

export const PARTS = ["all", "static", "tests"] as const;
export type Part = (typeof PARTS)[number];

/** The usage line for an argument list {@link partAsked} refuses. */
export const PART_USAGE = "usage: node tools/check/check.ts [--part static | --part tests [-- <vitest arguments>]]";

/** The part these arguments ask for and what goes on to Vitest, or undefined for arguments it does not take. */
export function partAsked(
  argv: readonly string[],
): { readonly part: Part; readonly vitest: readonly string[] } | undefined {
  const end = argv.indexOf("--");
  const own = end === -1 ? argv : argv.slice(0, end);
  const vitest = end === -1 ? [] : argv.slice(end + 1);
  if (own.length === 0 && vitest.length === 0) return { part: "all", vitest };
  // `--part all` is not taken: the whole check is asked for by no argument.
  const named = own[0] === "--part" ? PARTS.find((part) => part !== "all" && part === own[1]) : undefined;
  if (named === undefined || own.length !== 2 || (vitest.length > 0 && named !== "tests")) return undefined;
  return { part: named, vitest };
}

/** Whether a part runs every step but the tests. */
export const runsStatic = (part: Part): boolean => part !== "tests";
/** Whether a part runs the tests. */
export const runsTests = (part: Part): boolean => part !== "static";
