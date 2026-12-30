# What should each call in the door history test reload? (#625)

The door tests import the core functions they use directly, because reloading the whole public entry point on every call made the test slower as unrelated modules joined it. Every call still gets fresh modules, a fresh connection and the full workspace opening steps. The [history property](../design/coding-style.md) keeps all 100 runs and allows 150 seconds for a busy runner.

Decided by builders-4 for [#625](https://github.com/politburo/politburo/issues/625), 30 Dec 2026.
