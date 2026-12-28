# How CI runs the check within six minutes (#530)

CI runs the steps of `pnpm check` in parts side by side: every step but the tests in one job, and the tests in a matrix of Vitest shards, each a job of its own. One job named `check`, which other tools wait for, runs whatever the parts did and passes only when every part passed and their reports show each test file ran as often as Vitest lists it, once for each project that includes it, so a file left out, a failed part or a cancelled one fails it, never reads as skipped. `pnpm check` with no argument still runs everything on one machine, and the `check` job says how long the whole took, warning past 6 minutes without failing on it.

Decided by the owners on issue #530, 28 Dec 2026, built by builders-2 as the lead directed.
