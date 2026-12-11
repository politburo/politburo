# Working in this repository

Rules for anyone, person or agent, changing Politburo. The reasons behind them are in [docs/design.md](docs/design.md); the sections named below are the source, and this file is the short form. If the two disagree, the design document wins and this file needs fixing.

When you learn something non-obvious while working here (a trap, a subtle contract, a check that works), record it in this file or the closest doc as part of the same change.

## Layout

The server is TypeScript, split into two parts. The CLI is TypeScript as well and shares types with the server.

- **Core.** Every domain rule: grants, mailboxes, acks, claims, assignments, topology plan and apply. It knows nothing about the platform it runs on.
- **Host.** Supplies the core with six things: storage, wake, notify, identity, secrets and a runner. The first and only host is Cloudflare (Workers, one Durable Object per workspace with its built-in SQLite).

## Portability guardrails

These keep the core able to run off Cloudflare. Each is meant to be enforced by the build or the tests, not by review.

- **The core cannot see Cloudflare.** It is a separate package compiled without the Workers types, and lint bans platform imports.
- **The core's tests run in plain Node**, against a fake host over a local SQLite file.
- **No state in memory between calls.** The test harness builds a fresh core for every call.
- **Web-standard APIs only** in the core.
- **Receiving is pull-based:** `receive(cursor, wait)`. Presence is a heartbeat, not an open connection.
- **Timers tolerate firing late or more than once.**
- **Optional platform features sit behind an interface with a plain default.**
- **SQL stays within stock SQLite.**
- **The core never calls a provider directly.** Firing a routine or any other provider action goes through a provider adapter.

## Event log and write model

- **The event log is the source of truth.** It is append-only, one log per workspace. Message bodies, briefs and credentials are kept outside it.
- **Decisions come from models rebuilt from their own events** on each call, through the shared load function. A decision never reads a query model.
- **Events record what was decided, including computed facts,** so replay never recomputes them.
- **Two kinds of tables:** write-side indexes that belong to the domain, and query models. Both are updated in the same transaction as the events.
- **Each query model reads one kind of stream.** Projectors never read each other; joins happen at read time.
- **Handlers declare the streams they read and write.** A write across several streams is allowed only in a policy (events to commands) or the one documented exception in conditional send.
- **Event types are versioned.**

## Naming events

An event name claims only what the control plane itself did or witnessed.

- **Own decisions:** Applied, Created, Issued, Offered, Released, Bound, Unbound, Revoked, Retired.
- **Outbound requests:** Requested, then Accepted or Rejected.
- **Reports from others:** Reported, Acked, Declared.
- **Handovers:** Stored, HandedOver.
- **Time:** Elapsed, Lapsed, Expired.
- **Never used:** Started, Stopped, Died, Woke, Delivered, Read, Completed, Failed. The control plane cannot witness these.

Each event says who asserts it. Conclusions drawn from events are state, not events. A fact that arrives late is recorded when it arrives; nothing is retracted.

## Coding style

- **Models are rebuilt from events and never mutated.** Use an immutable class with a private constructor, or plain functions.
- **State is a discriminated union,** and the fold over events is exhaustive.
- **Handlers are thin:** load, decide, append.
- **Ids are branded types.**
- **Expected failures return a `Result`** with a stable error code. Exceptions are for bugs.
- **`interface` for contracts, `type` for data.** Unions of `as const` values instead of enums.
- **`readonly` throughout.**
- **Parse at the boundary** with the one schema library; inside, types are trusted.
- **Time and ids are passed in,** never read from a global.
- **No decorators and no dependency-injection container.**
- **Strict flags:** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, with exhaustive `switch` checking in lint.
- **Erasable syntax only:** no enums, namespaces or constructor parameter properties, so Node can run the TypeScript directly in tests.
- **Tests read as given events, when command, then events or error.**
- **Classes are fine outside the domain where they fit,** such as the Durable Object and host adapters.

## Documentation

- **This is a public-facing open source project.** Write the generic mechanism and failure mode. Leave out deployment specifics such as hostnames, customers and internal names.
- **GitHub appears only as one example of a system of record.**
- **Diagrams in Markdown are Mermaid,** so they render on GitHub and stay editable as text.
