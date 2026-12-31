# What must be hidden before rollout? (#631)

The one-use query reaches infrastructure before the Worker, so [verify every logging layer](../your-own.md#1-deploy-the-server) before rollout even with invocation logs off. Calling the parameter `token` helps heuristic filters but cannot replace `observability.redact_query_string: true`. The owners verified staging logs only and are holding production pending confirmation, including traces and exports.

Decided by the owners for #631 part 2, 31 Dec 2026.
