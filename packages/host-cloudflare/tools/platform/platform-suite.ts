import type { SmokeFetch } from "../smoke/smoke-run.ts";
import { type Clis, runSuite } from "../suite/suite-run.ts";
import type { Suite } from "./platform-run.ts";

/**
 * The suite the platform run gives its servers: the release suite through
 * `fetch`, with the run's limits and `clis` for the checks that run CLIs.
 * What the Worker told its owner may name the deployment, so only that it
 * told is printed, and a run in which it told anything fails, as no package
 * that passes tells.
 */
export function platformSuite({ fetch, clis }: { readonly fetch: SmokeFetch; readonly clis: Clis }): Suite {
  return async ({ baseUrl, ownerToken, checks, pauseMs, wakeBoundMs, update, longestUpdateMs, print }) => {
    const tellings: string[] = [];
    const outcome = await runSuite({
      fetch,
      baseUrl,
      ownerToken,
      print,
      tellOwner: (said) => tellings.push(said),
      checks,
      pauseMs,
      wakeBoundMs,
      clis,
      longestUpdateMs,
      ...(update === undefined ? {} : { update }),
    });
    if (tellings.length > 0)
      print(
        `The Worker told its owner ${tellings.length} thing${tellings.length === 1 ? "" : "s"}, which no package that passes does.`,
      );
    return tellings.length === 0 ? outcome : "failed";
  };
}
