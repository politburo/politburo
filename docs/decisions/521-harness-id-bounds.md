# Checking a standing join's harness id before the call (#521)

`join --standing` checks the harness id by the core's own test, `isHarnessId`, the one the event's schema uses, so the CLI refuses exactly the ids the server would. Such an id was refused on every run as `request_invalid` at `harness.id`, which names no variable, so the CLI now refuses it first with a usage line that names the variable it came from and sends nothing; it does not fall back to the next variable or to no id, since that would hide a harness's id that changed shape.

Labelled ready by the owners, 28 Dec 2026, first to go in one change with issue #516; at the lead's direction it goes on its own, from the commit written for PR #519, which drops it when it rebases.
