# When does an idle directory start discovery? (#634 step 6)

On the first use after an update. The directory previously had no alarm. Every successful directory open checks [durable progress](../design/web-view.md#one-inbox-across-workspaces) and sets a missing alarm while work remains. This needs no configuration, periodic trigger or manual command. A finished open reads the progress row and checks the partial pending index. It writes nothing for discovery.

The request commits before arming. If arming fails, the answer and any new pending name survive. The next open tries again, including after the platform exhausts its retries. Only the alarm scans names or probes workspaces. A batch commits a one-minute safety wake and its two cursors with the pending names. A reset after that commit can defer those probes until the next sweep. A timeout never means absence. A concurrent report wins over a late absence.

The initial scan reads each old name once and records one pending row for each name without a report. Each alarm scans at most four names and starts at most four probes concurrently. The two-second deadline bounds the wait even if a call never returns. The retry cursor moves past those calls. A full sweep with outstanding work waits a minute before starting over. A newly applied workspace uses the same producer as a later change. Once the scan ends, only pending entries need probing. After the last one settles the alarm stops.

With five pending names among either 10 or 10,000 settled names, the Workers pool counted two SQL row reads for the progress check. Selecting four names, looking ahead and saving progress took seven reads. The last page of one took four. After settlement the progress check took two reads. These counts exclude the ordinary directory schema check and the workspace calls.

Decided by the [local lead](https://github.com/politburo/politburo/issues/634#issuecomment-8289954800), 1 Jan 2027 UTC.
