# Session descriptors and the directory

Part of [the design](../design.md).

A session reports what it is attached to when it reports in, and a supervising agent filters the roster on those properties to choose whom to assign.

| Property | What it holds | Where it comes from |
| --- | --- | --- |
| `repo` | Host, owner and name of the repository | Listener CLI, from the git remote |
| `branch`, `commit` | What is checked out now | Listener CLI |
| `environment` | The cloud environment's name | Routine template, or the CLI if a session can read it |
| `network` | None, Limited or Full | Routine template, or reported |
| `location`, `harness` | Cloud or local; harness name and version | Listener CLI |
| provider, model | The model provider and the exact model ID the session is running | Routine template when it pins a model; otherwise reported by the session |
| `session` | The session ID | The routine fire response, or reported |
| `account` | The owning account | Control plane, from the template that fired the session; reported for a session attached by hand |
| `role`, groups, labels | Worker, team, anything the owner assigns | Control plane, set at enrolment |

Five rules shape it:

- **The CLI gathers it, not the model.** A `describe` command prints the descriptor as JSON for `report_in`, and the listener resends it each time it is re-armed. It costs no tokens, cannot be misremembered, and stays current when a branch changes.
- **Every property carries its provenance.** A value is either verified, because the control plane knows it first-hand, or reported by the session. Grants only ever read verified values; reported ones are for choosing a worker, never for deciding what it may see.
- **The shape is an open map.** A few well-known keys plus free labels, matched exactly. There is no query language.
- **Routines are registered as templates.** Each records the repository and environment its sessions start with. The directory can then answer for an agent with no live session, and `request_capacity` can pick the routine that fits.
- **Visibility follows the read grant.** Private repository names are sensitive, so another account sees only the properties the owner marked shareable.

Properties sit on the session, because the repository and environment are bound to it. Role and groups sit on the agent. A directive is still addressed to the agent; the descriptor only helps the supervisor choose which one.

## Provider and model

Every session records which provider and model it is running, so a supervisor can choose by capability and cost, and the audit trail shows which model did what.

- **Recorded at report-in and refreshed.** A model can be switched mid-session, so the listener re-sends the descriptor each time it is re-armed, and the control plane keeps the history of changes.
- **Stamped on every message.** Each message carries the sender's provider and model at send time, next to its authority stamp.
- **Queryable and enforceable.** `list_agents` filters on both. A position in the topology file may require a model or a set of models; a session that reports a different one is flagged, or refused if the position says so.
- **Usually reported, not verified.** The control plane cannot observe the model from outside. The value is verified only when the template that started the session pins it; otherwise it is the session's own statement, and grants do not depend on it.

## Subscription usage

A subscription's limits are shared by every session on the account, so the control plane tracks usage at two levels. The account carries how much of each limit window is used and when it resets. The session carries what it has consumed.

**What a Claude Code session can read** (Claude Code docs: status line, hooks, costs and errors pages, read 5 Dec 2026):

| Signal | Where it appears | Limits |
| --- | --- | --- |
| Remaining allowance | Status line input: `rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` and `resets_at` | Listed for Pro, Max and Ultra, not Team. Present only after the session's first response. Not documented for cloud sessions. |
| Consumption | Status line input: `model.id`, `cost.total_cost_usd` (a list-price estimate), input and output token totals. OpenTelemetry export: tokens and cost per request, by model. | Covers this session only. |
| Limit reached | `StopFailure` hook with the `rate_limit` matcher; the error text carries the reset time | Behaviour in a cloud session is not documented. |

No documented API lets an outside service query a subscription's usage, and hook input carries no usage fields. The readings therefore come from inside sessions.

**What a cloud session showed** (probe run in one cloud session, 5 Dec 2026, Claude Code 2.1.337):

- **The status line script did not run.** It was added to the user settings mid-session and never executed, so no `rate_limits` reading was available. This is not conclusive, because settings may be read only at session start.
- **The transcript carries consumption.** Each assistant entry has `message.model` and `message.usage` (input, output, cache read and cache creation tokens). The transcript also has `totalCostUSD` and `modelUsage` keys.
- **The transcript carries limit events.** A `quotaLimits` field appeared on 3 of about 19,000 entries. The latest had `status: "rejected"`, `rateLimitType: "seven_day"` and a `resetsAt` time. All three were written within ten seconds, all with a rejected status, on entries the client wrote itself (model shown as \<synthetic>, zero usage). In this session the field marked a refused request only; no early warning was recorded. The CLI must skip these synthetic entries when it reads the model.
- **Hooks run.** The session's launcher settings already define `SessionStart` and `Stop` hooks.

The transcript fields are not documented, so they can change between Claude Code versions without notice.

**How it is collected**

- **Transcript as the main source in cloud sessions.** The listener CLI finds the session's transcript from `CLAUDE_CODE_SESSION_ID` and reads the model, the token totals and any `quotaLimits` entry each time it is re-armed. This needs no settings change in the repository.
- **Status line where it runs.** In a local session, and in a cloud session if a start-of-session test shows it runs, the status line script writes its input to a file and the CLI sends the limit windows from it. This is the only source of a remaining percentage.
- **Estimate otherwise.** Without the status line, the control plane estimates an account's headroom from the consumption its sessions report, and corrects the estimate whenever a session reports a limit hit and its reset time.
- **Limit hit reported at once.** A `quotaLimits` entry with a rejected status, or a `StopFailure` hook with the `rate_limit` matcher, marks the account exhausted until the reset time. Wakes to it are held instead of spent.
- **Counted by the control plane itself.** Routine fires per account and per routine are counted at the point of firing, so the hourly fire limits need no reporting.

**Rules for the readings**

- **Reported, not verified.** Like model, usage is what the session says about itself.
- **Every reading carries its time.** Any session on an account refreshes that account's figure. An idle account shows the age of its last reading.
- **The percentage is account-wide.** It includes the person's own chat and any sessions outside the workspace. The control plane sees total headroom, and can attribute only the part its own sessions report.

**Where it is used**

- `list_agents` can filter by the headroom of a session's account.
- `request_capacity` and the routine wake choose the account with the most allowance left among those the topology may use.
- The web view shows each account's usage and reset times.
