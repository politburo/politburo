# Why rotate the workspace checks? (#631)

Thirteen checks taking 1.5 seconds each cannot all finish in five seconds with four slots, so refreshing the same twelve first would keep the last one out forever. Give unstarted names priority over failures and [previous admissions](631-workspace-checks.md), with a full two seconds for each attempt. Ignore late answers but keep their slots until settlement or the page deadline.

Decided by the lead for #631 part 2, 31 Dec 2026.
