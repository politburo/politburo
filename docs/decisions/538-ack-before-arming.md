# Read and ack listed mail before arming the listener (#538)

The standing instructions, and the line of `join` and of the start hook that says to arm the listener, say to read and ack the mail enrol or join listed before arming it, and the stop hook's reason says the same. A listener prints again at its start what is not yet acked, and one run with `--once` ended on such a repeat; nothing in `--once` changes.

Asked for in a comment on issue #538, 29 Dec 2026, and directed by the lead the same day.
