# Which charter stays when two fetches cross? (#611)

The first admin binding can change the people named in a charter without changing the topology version. A fetch that sends `politburo-handover: reads` receives `handoverSequence`, the workspace sequence of the original `CharterHandedOver`, even on retry. The server already uses that sequence to choose the words. Report-in and the events stay unchanged.

For one session and topology, the higher version wins. On a tie, a known sequence beats an unknown one, then the higher sequence wins. With neither known, the incoming answer wins as before. A fetch prints the winner. Enrol and join still receive the report-in answer, but replaying it cannot replace a later charter on disk. A new generation starts afresh.

All three writers take the same file claim before reading, comparing and replacing the charter. They use the standing join’s wait and recovery rule, which treats a claim unchanged through ten seconds of ordinary clock steps as abandoned. A failed claim never permits an unlocked write.

An older server ignores the header. Its answers lack a sequence, as do files kept by older CLIs, which still load. An older CLI gets the old reply, but its strict file reader refuses a file with the new field. The session keeps its state. Its `charter` command says the charter cannot be read and its hook cannot print it. Running that CLI’s `fetch-charter` replaces the file without the sequence and loses the tie-break. Avoid mixing CLI versions in a shared home.

Decided by the lead on 30 Dec 2026, before #556.
