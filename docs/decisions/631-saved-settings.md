# How do existing configurations gain query redaction? (#631)

The packaged command adds missing [query redaction](631-query-redaction.md) and reports it on new runs and upgrades. Preserve unrelated options and leave logging off where no observability was configured. Explicit false stops before Wrangler runs and tells the operator to set true or remove the option.

Decided by the owners for #631 part 2, 31 Dec 2026.
