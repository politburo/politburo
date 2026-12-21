# The build loop

How Politburo is built, step by step, by a maintainer, a lead session and builder sessions. [AGENTS.md](../AGENTS.md) holds the rules for changing the code; this file holds the loop around them, so a lead on any machine runs it the same way. A lead that learns something about the loop records it here, in the same change, and never only in its own memory.

## Who does what

- **The maintainer** is a person. They approve what only a person may: credentials, a registry's settings, a deploy to production, a change to the harness configuration (`.claude/settings.json`), and any change to a decision already recorded in the design.
- **The lead** is a session. It takes the design decisions inside a package, splits packages into steps, directs builders, merges, deploys and keeps the documents current. It applies the `ready` label only where the maintainer has delegated that to it, as AGENTS.md allows. It escalates to the maintainer only what is difficult or theirs alone.
- **Builders** are sessions that each take one issue from `ready` to a converged pull request.

When the team works through Politburo itself, the lead directs a team lead position by mail, and that position briefs and supervises the builders. The lead keeps its own effort for decisions, reported departures, merges and deploys, and leaves briefing, review loops and waiting on checks to the team.

## One step

1. **Split and decide.** The lead writes the step as a sub-issue from the plan-step template, and settles its open design questions with a date. The issue is then labelled `ready`, by the maintainer or by the lead where that is delegated. A question that would change a recorded decision goes to the maintainer before anything is written.
2. **Direct.** One directive per issue, naming the issue, what merged before it and what the lead has settled. The directive asks for an acknowledgement, and the work is not taken as started until one arrives.
3. **Build.** The builder follows AGENTS.md: tests first, `pnpm check` read in full, the review rules under "Code review", a draft pull request made ready when the local review is clean. It reports the pull request and head commit, both checks' state, unresolved threads, every decision beyond the issue and every finding it declined.
4. **Verify before merging.** The lead checks for itself, on the head commit the builder named: the `check` run succeeded, the review finished on that commit (or the pull request says the review was local and why), and no thread is unresolved. It confirms the pull request brings the design, the plan and the README's Status up to date, as the step-closing rule in AGENTS.md asks, and sends it back if one lags: that rule is met in the same pull request, never after. It reads the reported departures and decides on them. Beyond that it does not read a diff that passed check and review.
5. **Merge.** Squash, pinned to the head commit that was verified (`gh pr merge --squash --match-head-commit <sha>`), then delete the branch.
6. **After the merge.**
   - Tell the team by mail what merged and at which commit, and ask for an acknowledgement. A session knows only what reaches its mailbox.
   - Update any progress view kept outside the repository to say the same as the README and the plan.
   - If the host or the CLI's wire behaviour changed, deploy: staging, its smoke run, then production once the maintainer has approved it, and its smoke run. Tell the team a deploy happened, since calls in flight are reset some minutes later.

## Rules of the loop

- **A builder's model is set explicitly,** to one the maintainer has named. A builder started without one inherits the lead's model, which is the costliest.
- **One builder per issue, and builders in parallel only on work that does not overlap.**
- **A ready claim is checked, not believed.** Builders hand back while a review is still running, and a label a message says was applied may not be. Read the check runs, the threads and the labels before acting on a report.
- **A finding that arrives after a hand-back goes to the same builder,** which still holds the context, and both checks are awaited again on the new head.
- **A branch is deleted only after its pull request is merged and the builder has said it holds nothing unpushed.**
- **A blocked action is reported, not worked around.** When the harness or a permission refuses something, the lead finishes the rest and tells the maintainer what is blocked.
- **Every issue and pull request mentioned to a person is a link.**
- **Keep a wait on the inbox running while work is in flight,** so a builder's report is not left unread.

## What stays out of this repository

Deployment details (hostnames, account ids, tokens, a deployment's configuration) live with the deployment, never here. A progress view private to the maintainer is linked from wherever the lead keeps its pointers, not from this file.
