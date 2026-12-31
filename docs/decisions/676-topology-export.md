# Who can recover the applied topology? (#676)

An owner or admin can recover the same full document at the current applied version. Both may already plan and apply changes. Omitting a grant from the recovered file could delete it on the next apply. Sessions cannot export. A valid session, a person without management rights and a request for an absent topology receive the same access refusal.

Read the binding, document and version in one transaction. Keep only the file’s declarations, including limits at the places that set them. An open group member is runtime state. Its group declaration belongs in the file.

The CLI writes YAML with the version in a comment. Apply ignores comments. Run plan first, compare the version and review the changes, then supply the base version and plan hash explicitly. When ordinary YAML exceeds the file limit, use compact JSON under explanatory YAML comments. If the whole file cannot be recovered, give recovery advice on standard error and leave standard output empty.

Decided by the owners on [#676](https://github.com/politburo/politburo/issues/676#issuecomment-8261943779), 31 Dec 2026.
