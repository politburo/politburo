# Which Retry result survives? (#631)

Keep up to 64 unfinished searches in directory memory by verified session id, starting over on eviction or session change. Reserve a turn before reading candidates and return a result only if it still owns that turn. This prevents a late answer from restoring a name a newer request already dropped.

Decided by the builders for #631 part 2, 31 Dec 2026.
