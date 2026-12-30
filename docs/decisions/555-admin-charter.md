# When does a charter name admins? (#555)

The first admin binding in a topology adds admins to the people who may direct each position and whom it may message. These lines describe roles, so they stay even when the last admin leaves. A topology where no admin has ever been bound keeps its existing charter.

Compare the workspace sequence of that first `RoleBound` with the sequence of the `SessionBound` or `CharterHandedOver` that gave the session its charter. Both can have the same time and topology version. A session with the old text hears of the change on `receive` and `heartbeat` until a fresh handover. Retrying an earlier fetch gives its original text. No new event or event version is needed.

The built-in grants cover both roles. The mail writer still records version 2, so it refuses sends from or to admins until #556. A person holding both roles acts as owner.

One question remains before #556 opens admin bindings. How should the CLI keep the later of two handovers of one version when their replies cross? [People's mailboxes](../design/mcp-tool-surface.md#peoples-mailboxes), under “Released CLIs and servers”, calls for the handover sequence to break ties. [#611](https://github.com/politburo/politburo/issues/611) covers the answer, the saved charter and concurrent writes.

Decided by the owners on #526, implemented by builders-1 in #555, 30 Dec 2026.
