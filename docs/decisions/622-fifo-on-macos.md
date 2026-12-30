# Whether the CLI reads standard input differently for macOS (#622)

On macOS with Node 26, `process.stdin` read as a stream never ends on a FIFO opened with the shell's `<`, while a blocking read of the same FIFO and the pipe Node gives a child both work, with or without the CLI starting itself again for a proxy. That is Node's fault, so the CLI keeps reading standard input as it does. The tests that fed it a FIFO feed it the pipe Node gives a `cat` on macOS instead, since that still lets the process that started the CLI again be killed before the input ends.

Decided by the owners, 30 Dec 2026.
