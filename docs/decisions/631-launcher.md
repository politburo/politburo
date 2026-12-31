# What reaches the browser launcher? (#631)

Pass only the five-minute link as a URL argument to the desktop opener without invoking a shell. Give it only desktop settings and no CLI streams, since inheriting the parent environment could expose a long-lived token. The link can still appear in local process listings or browser history, so use a trusted machine.

Decided by the builders for #631 part 3, 31 Dec 2026.
