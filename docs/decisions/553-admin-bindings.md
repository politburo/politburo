# Who can change an admin binding, and what survives removal? (#553)

Only a topology owner can bind or unbind either role, and only owners count for takeover and the last-owner check. After the [reader](557-binding-reader.md) passed staging, the core writes version 2 for both roles while requests still take only owners. The removal preview names every binding left and its remaining owners because only they can unbind it, even when the deployment's owner removed the person.

Decided by the owners on #526 and the lead on #553, 30 Dec 2026.
