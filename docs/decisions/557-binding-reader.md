# How can a server roll back after the first admin binding? (#557)

Ship a reader for version 2 of `RoleBound` and `RoleUnbound` before any command writes it, so a rollback from the next step can load every topology. Version 1 upcasts without changing the recorded facts, and takeovers still move only owners. Requests, sends and their retries keep the owner-only rule until their own steps.

Decided by the owners on #526, implemented by builders-4 in #557, 30 Dec 2026.
