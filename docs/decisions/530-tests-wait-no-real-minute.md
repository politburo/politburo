# How the slowest tests stop waiting on a real clock (#530)

The release suite's limit check runs on a faked `Date`, which the Worker under test reads too, so its tests move that clock rather than wait for a minute to turn, and the publish step's waits, in bash's own seconds, which no test can fake, run side by side. The core's tests take one 30-second timeout for the package, as the CLI's did in #305. On the owners' word, `.coderabbit.yaml` maps `tools/check/AGENTS.md` onto every file under `.github/workflows`, which run the checks in parts.

Decided by the owners on issue #530, 28 Dec 2026, through the lead, built by builders-2 as the lead directed.
