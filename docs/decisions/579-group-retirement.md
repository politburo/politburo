# What does an apply record when a group disappears? (#579)

Version 7 lists every removed group once, even an empty one, with separate lists of the position ids it drains and terminates. Sort groups by key and ids within each list so the same removals always have the same order. A group drain alone can justify the apply’s deadline, while a termination ends immediately and carries no deadline.

Decided by the lead, 30 Dec 2026.
