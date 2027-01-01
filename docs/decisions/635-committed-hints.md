# When can a page hear about a change? (#635 part 2)

Send [page hints after commit](../design/runtime-and-deployment.md#page-hints-after-commit) so a rollback or replay never prompts a read. Combine the command and its policies into one hint per person and kind. Start each notification independently so a stalled recipient cannot delay the workspace wake or the caller.

The local lead [approved the split and cost limit](https://github.com/politburo/politburo/issues/635#issuecomment-8290725976) on 1 Jan 2027 UTC.
