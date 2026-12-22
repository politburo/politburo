# The build loop

How Politburo is built, step by step, by a maintainer, a lead session, builder sessions and, where the topology has one, a reviewer session. [AGENTS.md](../AGENTS.md) holds the rules for changing the code; this file holds the loop around them, so a lead on any machine runs it the same way. A lead that learns something about the loop records it here, in the same change, and never only in its own memory.

## Who does what

- **The maintainer** is a person. They approve what only a person may: credentials, a registry's settings, a deploy to production, a change to the harness configuration (`.claude/settings.json`), and any change to a decision already recorded in the design.
- **The lead** is a session. It takes the design decisions inside a package, splits packages into steps, directs builders, merges, deploys and keeps the documents current. It applies the `ready` label only where the maintainer has delegated that to it, as AGENTS.md allows. It escalates to the maintainer only what is difficult or theirs alone.
- **Builders** are sessions that each take one issue from `ready` to a converged pull request.
- **The reviewer**, where the topology has one, is a session that reviews pull requests it did not write, posting COMMENT reviews and mailing the lead each review's level and counts. It gives the second review whenever one is due (see the rule below); where the topology has none, or it is busy or not staffed, another builder takes that part.

When the team works through Politburo itself, the lead directs a team lead position by mail, and that position briefs and supervises the builders. The lead keeps its own effort for decisions, reported departures, merges and deploys, and leaves briefing, review loops and waiting on checks to the team.

## One step

1. **Split and decide.** The lead writes the step as a sub-issue from the plan-step template, and settles its open design questions with a date. The issue is then labelled `ready`, by the maintainer or by the lead where that is delegated. A question that would change a recorded decision goes to the maintainer before anything is written.
2. **Direct.** One directive per issue, naming the issue, what merged before it and what the lead has settled. The directive asks for an acknowledgement, and the work is not taken as started until one arrives.
3. **Build.** The builder follows AGENTS.md: tests first, `pnpm check` read in full, the review rules under "Code review", a draft pull request made ready when the local review is clean. It reports the pull request and head commit, both checks' state, unresolved threads, every decision beyond the issue and every finding it declined. Its ready line also gives its local review's tool and level and its counts of important and minor findings, and it sends that line only once the review has finished on that head (see the rules below).
4. **Verify before merging.** The lead checks for itself, on the head commit the builder named: the `check` run succeeded, the review finished on that commit (and, where a second review is due, the second review finished on it and its reviewer resolved its threads; where CodeRabbit could not review, the pull request says why), and no thread is unresolved. It confirms the pull request brings the design, the plan and the README's Status up to date, as the step-closing rule in AGENTS.md asks, and sends it back if one lags: that rule is met in the same pull request, never after. It reads the reported departures and decides on them. Beyond that it does not read a diff that passed check and review.
5. **Merge.** Squash, pinned to the head commit that was verified (`gh pr merge --squash --match-head-commit <sha>`). A cloud builder's branch is left in place; a branch the lead made itself is deleted (see the rules below).
6. **After the merge.**
   - Tell the team by mail what merged and at which commit, and ask for an acknowledgement. A session knows only what reaches its mailbox.
   - Update any progress view kept outside the repository to say the same as the README and the plan.
   - If the host or the CLI's wire behaviour changed, deploy: staging, its smoke run, then production once the maintainer has approved it, and its smoke run. Tell the team a deploy happened, since calls in flight are reset some minutes later.

## Rules of the loop

- **A builder's model is set explicitly,** to one the maintainer has named. A builder started without one inherits the lead's model, which is the costliest.
- **One builder per issue, and builders in parallel only on work that does not overlap.**
- **A ready claim is checked, not believed.** Builders hand back while a review is still running, and a label a message says was applied may not be. Read the check runs, the threads and the labels before acting on a report.
- **A finding that arrives after a hand-back goes to the same builder,** which still holds the context, and both checks are awaited again on the new head.
- **A ready line is not ready until the review has finished.** A builder runs its local review once, on the final head, at the level that includes minor findings, and sends its ready line only when that review has finished. The ready line names the review's tool and level and gives the counts of important and minor findings. Two pull requests were once merged on "the review was local" while the review was still running, or had left the minor findings out, and both needed a follow-up.
- **A second builder reviews every pull request while CodeRabbit is rate limited, and any CodeRabbit cannot review.** While CodeRabbit is rate limited, every pull request has a second review, whether or not CodeRabbit reviewed it; at any time, so does one CodeRabbit refuses or fails to review. The one exception is a small follow-up push whose CodeRabbit check ended skipped: its author reviews that commit and says so on the pull request, as AGENTS.md says. A session other than the author reviews the final head at the level that includes minor findings: the topology's reviewer where the topology has one, or another builder when it has none or the reviewer is busy or not staffed. It posts its findings as review comments on the lines they concern, so each opens a thread that the lead's check before merging sees, and once its review has finished it sends the lead the head it reviewed, the review's tool and level, and its counts of important and minor findings. The author answers each finding in its thread, with the commit that fixes it or why it is wrong, within the same two rounds, and does not resolve these threads: the session that reviewed checks each fix in the head and resolves its own thread once it agrees, or says in it why not, so the author never grades its own fix. The author's own local review does not stand in for it. The lead does not run reviews itself, since it is the costliest session: it directs the reviewer or another builder to review.
- **A cloud builder's branch is not deleted after a merge.** A cloud session can push to one branch only, so it resets that branch onto the base and reuses the name for its next change. A delete from the lead can cross with that push and remove unmerged work from the remote, which has happened twice (both times the builder still held the work locally). The lead leaves a builder's branch alone, and deletes only a branch it made itself, once its pull request is merged.
- **A blocked action is reported, not worked around.** When the harness or a permission refuses something, the lead finishes the rest and tells the maintainer what is blocked.
- **Every issue and pull request mentioned to a person is a link.**
- **A pull request for part of an issue says "Part of #N", not "Closes #N".** GitHub closes an issue when a pull request whose description says "Closes" merges, which would close an issue with work still to do.
- **Keep a wait on the inbox running while work is in flight,** so a builder's report is not left unread.

## What stays out of this repository

Deployment details (hostnames, account ids, tokens, a deployment's configuration) live with the deployment, never here. A progress view private to the maintainer is linked from wherever the lead keeps its pointers, not from this file.
