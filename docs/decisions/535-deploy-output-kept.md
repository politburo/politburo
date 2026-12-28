# A deploy run as a process group keeps what its command printed (#535)

A deploy keeps its command's output until both its pipes close, closing them itself a second after the group ends if a process that left the group holds them, or at once on an interrupt after the command's exit, and a limit that falls in that second no longer marks a command that ended on its own as stopped. No output was seen lost before, so this is the contract Node gives, not a fix of a loss seen.

Decided by the lead, directing issue #536, 28 Dec 2026, as the fix of #535 in the same pull request.
