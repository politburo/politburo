# How far does With me search on the team page? (#637 part 6)

[Decided by the lead on 2 January 2027](https://github.com/politburo/politburo/pull/749#issuecomment-8296806668).

Keep the [existing indexes](637-personal-team.md). One deliberate page request examines up to five batches of 100 candidates per direction and displays up to 50 exchanges. The sparse case measured about 2,000 rows read and none written for the conversation. A longer history did not raise that cost. If people repeatedly encounter several empty pages in a row, use the observed page counts to decide whether to add an index as a separate change.

The reader chooses **Older** even when the current page has no match. Never fetch the next page automatically. When more history remains, say that none of the messages searched so far on this page were with the chosen team or position. Give the time of the last candidate examined. A buffered message still belongs to the next page. Only a search with no continuation can say there are no more messages.

Carry both log boundaries, the workspace, the chosen scope and the subteam choice on the link. Keep a way back to the team page. Changing scope starts at the latest page. A position keeps its original id across generations. The [team page](../design/web-view.md#reading-with-me-from-the-tree) never treats a mail filter as a recipient.
