# The smoke run's pause against a local server on CI (#540)

The smoke run against the packed host's local server on CI pauses 6 seconds, not 1, so its step 6 fails only past a round trip of 3 seconds: there it shares the runner with the suite's other checks, started beside it, and an empty receive's round trip, under 150 milliseconds in nine runs of ten, reached 2133, a stall of the runner and not of the code; 6 seconds allows half again that worst and adds about 30 seconds to a run. A run against a deployed server keeps its pause of a second and its bound of half of it, which says something true about a deployment (#170), and neither run retries step 6 or drops the bound.

Decided by the lead, directing issue #540 by the owners' word, 29 Dec 2026.
