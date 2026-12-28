import type { SmokeFetch } from "./smoke-run.ts";

// What the smoke run's tests and the release suite's share: the run's clock,
// and the search for the credentials the Worker gave in its answers.

/**
 * The run's clock in every test: the real one, except that step 6 reads the
 * round trip the test set, so no test of the run hangs on the runner's speed.
 * The measured receive is the run's first receive. Once it is answered, the
 * clock reads its start plus the wait it asked plus `roundTrip` until the
 * run's next request, then runs on from there, so every other time the run
 * reads stays real: a receive answered before its wait, or a listener
 * answered before the send, still fails as it would.
 */
export type SetClock = { readonly now: () => number; readonly fetch: (inner: SmokeFetch) => SmokeFetch };

export function setClock(roundTrip: number): SetClock {
  let offset = 0;
  let held: number | undefined;
  let measured = false;
  // The time the clock last gave the run: for the measured receive, the run's own start of it.
  let last = 0;
  const real = (): number => performance.now() + offset;
  return {
    now: () => {
      last = held ?? real();
      return last;
    },
    fetch: (inner) => async (url, init) => {
      if (held !== undefined) {
        offset += held - real();
        held = undefined;
      }
      if (measured || !url.endsWith("/v1/receive")) return inner(url, init);
      measured = true;
      const sent: unknown = JSON.parse(String(init.body));
      const wait = typeof sent === "object" && sent !== null ? Reflect.get(sent, "wait") : undefined;
      if (typeof wait !== "number") throw new Error("The run's first receive does not ask to wait");
      const started = last;
      const response = await inner(url, init);
      // A receive answered before its wait is left as it came, for the run's own check of the hold.
      if (real() - started >= wait) held = started + wait + roundTrip;
      return response;
    },
  };
}

/** Every string under a key named `code`, `token` or `text` in the answers: the codes and tokens the Worker gave. */
export function credentialsIn(texts: readonly string[]): readonly string[] {
  const found: string[] = [];
  const walk = (value: unknown, key: string): void => {
    if (typeof value === "string") {
      if (["code", "token", "text"].includes(key)) found.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
    } else if (typeof value === "object" && value !== null) {
      for (const [name, inner] of Object.entries(value)) walk(inner, name);
    }
  };
  for (const text of texts) walk(JSON.parse(text), "");
  return found;
}

export function slices(secret: string): readonly string[] {
  return [secret, secret.slice(0, 12), secret.slice(-12)];
}
