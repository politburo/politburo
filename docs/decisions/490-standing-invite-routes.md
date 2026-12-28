# How a standing invite reaches the server (#490)

A join with a standing invite goes through `report_in`'s one credential field, as a code and a role invite do, with its bound raised to 134 characters, and a text that does not check is refused as every credential is, `enrolment_code_invalid`, so a forged invite learns nothing a forged code does not. The owner's three routes are new: issue answers the invite's text once, computed from its stored id and never kept, and the list, judged afresh for an owner at each call, never shows it. An owner's list of positions names the invite a session joined by, for a client that reads the charter header alone, since the released CLIs up to 0.5.0 refuse a key they do not know.

Decided by builders-2 in the routes' change, within the design the maintainer approved (PR #485), 28 Dec 2026.
