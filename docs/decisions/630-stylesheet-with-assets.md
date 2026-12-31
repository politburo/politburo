# When does the web view get its stylesheet? (#630)

With the assets the host serves, in [#642](https://github.com/politburo/politburo/issues/642), since until a host mounts the package nothing serves a stylesheet. It is written from [the look](../design/web-view.md#the-look) the design records: its variables, the rule for `.body` that keeps a message's newlines, and light and dark. The lead added that to #642's done-when, and the first page renders plain HTML until then.

Decided by builders-3 for [#630](https://github.com/politburo/politburo/issues/630), 30 Dec 2026.
