# How the slowest tests stop waiting on a real clock (#530)

The release suite's limit check waits for times of the server's clock minute, so its tests now run it on a faked `Date`, which the Worker under test reads too, and the check's waits move that clock rather than wait; the test of every check side by side runs every check but the limit on the real clock, since the session and close checks failed when the clock moved under them. The publish step's own waits are whole seconds of bash's clock, which no test can fake, so its runs with a fake `npx` wait side by side, each in its own folder. The CLI's retry waits in a process the tests start, and its main test's three seconds to see a process outlive its starter, are left as they are.

Decided by the owners on issue #530, 28 Dec 2026, built by builders-2 as the lead directed.
