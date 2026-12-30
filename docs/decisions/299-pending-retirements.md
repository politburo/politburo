# Where should a report-in keep unfinished cleanup? (#299)

Keep pending retired position ids in a file beside `report-in.json`, named by a digest of the same server, workspace and credential id. An older CLI rejects the entire command file on an unfamiliar field, which can cost a retry its command id. Record the list before moving the command's position to the new one so another retirement cannot hide either state.

Decided by the lead, 30 Dec 2026.
