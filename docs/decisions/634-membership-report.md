# What identifies a workspace membership report? (#634 part 1A)

Take the workspace name and store from the same Durable Object. In one read transaction, fold every topology’s role bindings and pair the distinct person ids with the greatest workspace log sequence of a binding event, zero before the first. A missing name or event store gives no report, while an empty report is an explicit replacement for discovery hints and grants no access.

Decided by the builders under the lead’s ruling, 1 Jan 2027 UTC.
