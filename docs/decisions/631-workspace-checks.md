# Which workspaces may a browser name? (#631)

Ask each directory candidate whether it has an applied topology. Only then open the workspace and read current roles. A creator must hold a role too. Recheck the session after the reads. The browser sees only names that passed, and the list always says it is incomplete.

Allow four concurrent checks, two seconds per answer and five seconds per page. Retry rechecks admitted names, continues with untried names and revisits failures last. Only the directory object holds progress, keyed by verified session id. It keeps up to 64 unfinished searches in memory. Eviction starts a fresh scan. This temporary ordering needs no new schema and grants no access.

Decided for #631 part 2, 31 Dec 2026.
