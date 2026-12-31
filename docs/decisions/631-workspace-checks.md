# Which workspaces may a browser name? (#631)

Ask each directory candidate whether it has an applied topology. Only then open the workspace and read current roles. A creator must hold a role too. Recheck the session after the reads. The page always says the list is incomplete. Only a fresh yes puts a name on the admitted list.

Allow four outstanding checks per page. Each gets a full two seconds within the five-second budget. A timeout ends admission for that read. It keeps its slot until the call settles or the page ends. Ignore late answers.

Thirteen workspaces taking 1.5 seconds each cannot all answer within five seconds. Rechecking the same first twelve would leave the last one out forever. Retry starts with untried names, then failures, then the previous page's admissions. A name that passed earlier in this browser session and now times out or has yet to be checked appears as **Unconfirmed**. It carries no link, count or access. A refusal removes it. A name that never passed stays hidden.

Only the directory object holds progress, keyed by verified session id. It keeps up to 64 unfinished searches in memory. Eviction starts a fresh scan. This temporary ordering needs no new schema and grants no access.

Decided for #631 part 2, 31 Dec 2026.
