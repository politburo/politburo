# Implementation plan

This plan orders the work described in [design.md](design.md). Its first goal is a minimum version that the sessions building Politburo can use to coordinate with each other. Status: agreed on 11 Dec 2026.

This file holds the order of work and the reasons for it. Status and detail live in the issue tracker: each work package below is an issue, and sub-issues are added to it when its work is planned.

## The minimum version: mail with authority

The setting is a lead session and a few worker sessions, on one or two accounts, working in this repository. The minimum version lets them:

- **Enrol and report in.** A session trades an enrolment code for a position and receives its charter.
- **Send, receive and ack.** Grants are checked on every send, so a directive is refused unless the sender's role allows it.
- **Stay reachable.** A listener runs under a monitor and is re-armed at session start. A test on 11 Dec 2026 showed that a pending monitor keeps a cloud session's VM running.
- **Include people.** A person sends and reads through the CLI, using a single owner token.

It leaves out the following. Each has a workaround that is acceptable while the team is small.

| Left out | Workaround until built |
| --- | --- |
| Wake by routine fire | If a listener dies, a person restarts that session |
| Assignments and exclusive claims | The lead names the work item in a directive; the system of record shows who has it |
| Re-applying a topology over a running one | First apply and additive changes only |
| MCP surface | Agents call the CLI through their shell, run from the repository checkout, so nothing needs publishing to npm |
| Web view and sign-in | The CLI with the owner token |

## Dependency graph

An arrow means "must exist before". Packages 0 to 9 make up the minimum version.

```mermaid
flowchart TB
  S["0 Repo scaffold<br/>strict TypeScript, lint bans, Node test harness, CI"]
  K["1 Core kernel<br/>ids, Result, event envelope, store and load, host interfaces"]
  T["2 Topology<br/>parse file, compute grants, first apply"]
  P["3 Position<br/>positions created by apply, enrolment code, report-in, session binding, session token, charter"]
  A["4 Authority check on send<br/>check on a send, role bindings, people; done"]
  D["5 Delivery and mailbox<br/>send, body store, inbox, receive, fetch, acks, mailbox token; done"]
  O["6 Operations layer and HTTP API<br/>HTTP boundary, callers, error envelope, a route for every operation, the wait handed to the host; done"]
  H["7 Cloudflare host<br/>Durable Object, SQLite storage, Worker, owner token, credential key, waiting receive and alarm built; deploy waits on a maintainer's account"]
  C["8 CLI<br/>client, state and enrol built; send, inbox, ack, listen, owner mode to come"]
  Kit["9 Session kit<br/>hooks, heartbeat, standing instructions"]
  MVP{{"Minimum version: the team coordinates through Politburo from here"}}
  M["10 MCP surface"]
  As["11 Assignments and claims"]
  W["12 Wake<br/>receipt timeout, routine fire, fire budget"]
  R["13 Topology re-apply<br/>plan, drain, the four rules"]
  V["14 Web view and sign-in"]
  Dir["15 Directory, descriptors, usage"]
  X["16 Search, timed delivery, briefs, bridges"]

  S --> K
  K --> T --> P
  T --> A
  P --> A
  K --> D
  P --> D
  A --> D
  D --> O
  K --> H
  O --> H
  O --> C
  H --> Kit
  C --> Kit
  Kit --> MVP
  MVP --> M
  MVP --> As
  MVP --> W
  MVP --> R
  MVP --> V
  MVP --> Dir
  As --> X
  W --> X
```

## Work packages

| # | Issue | Package | What it delivers | Design section |
| --- | --- | --- | --- | --- |
| 0 | [#2](https://github.com/politburo/politburo/issues/2) | Repo scaffold | Workspace layout with separate core, host and CLI packages; strict compiler flags; the lint rule that bans platform imports in the core; a Vitest harness that runs the core's tests in plain Node, with a fake host over a local SQLite file and a storage contract test; enola rules for layer order and cycles; ripgrep for agents; one check command that also verifies the dependency, action and enola pins; CI. Done on 12 Dec 2026 | Coding style; Cloudflare first, portable by construction |
| 1 | [#3](https://github.com/politburo/politburo/issues/3) | Core kernel | Branded ids, `Result`, the event envelope (version, who asserts it, two times), the event store and shared load function, and the host interfaces. The event store replaces the provisional storage interface the scaffold left in the core, and the scaffold's fake host and harness grow to cover the new interfaces. Done on 15 Dec 2026 | The event log; The write model |
| 2 | [#4](https://github.com/politburo/politburo/issues/4) | Topology | Parsing and normalising a topology file, computing the grant set, and a first apply that records both in the log, with this project's topology file, `topology/build.yaml`. Done on 15 Dec 2026 | Topology as code; Workspaces, topologies and positions |
| 3 | [#5](https://github.com/politburo/politburo/issues/5) | Position | Positions created by an apply, enrolment codes, report-in, session binding with a generation, the session token, and the charter returned at report-in, generated from the recorded grant set and never stored, its version recorded on the binding. Enrolment codes and session tokens are computed from a key the host holds, never stored. The listener's mailbox token moved to package 5. Done on 16 Dec 2026 | Report-in and the role charter |
| 4 | [#6](https://github.com/politburo/politburo/issues/6) | Authority check | Deciding whether a send is allowed from the same recorded grant set the charter is generated from, and stamping the message with the membership used. People's role bindings, which bring people into the charter with how to escalate to one. Deciding who may issue an enrolment code and apply a topology. The check on a send between positions is built (16 Dec 2026): a pure function that returns the stamp or `send_not_authorised`, sharing one reach rule with the charter; Delivery records the stamp. People's role bindings are built (16 Dec 2026): one stream per topology with the built-in `owner` role, the first owner bound by the topology's first apply, and owners binding and unbinding others, never the last. People in the check and the charter are built (16 Dec 2026): an owner directs and messages every position of its topology and every position messages the owners, through grants built into every topology, and the charter names those roles and how to escalate to a person. Only an owner applies a topology that exists or issues a code for one of its positions. Done on 16 Dec 2026 | Authority: an example policy |
| 5 | [#7](https://github.com/politburo/politburo/issues/7) | Delivery and mailbox | Send, which calls the authority check, records its stamp on the message and stores nothing for a refused send; pull-based receive with a cursor and a wait, the receipt and processing acks, the inbox query model, message bodies stored outside the log, and the listener's short-lived, receive-only mailbox token, which moved here from package 3 to arrive with the receive call and re-arming that give it meaning. Whether a session replaced by a later report-in is told is decided here. The send is built (16 Dec 2026, [#69](https://github.com/politburo/politburo/issues/69)): a `Message` model that decides it and records `MessageStored` with the stamp, the body's size and a delivery id per recipient; a `Delivery` model whose `DeliveryCreated` a policy records for each recipient, a position or each holder of a person role; the body in its own table, written beside the events through a handler's `storeContent`; and a notice to each position recipient after the commit. The inbox is built (17 Dec 2026, [#70](https://github.com/politburo/politburo/issues/70)): the first query model, and with it the kernel's projectors, kept up to date by `handle` in the command's transaction and rebuilt alone when the workspace is opened and a projector's version has changed; the inbox lists a mailbox's deliveries after a cursor, at most 100 a page. Receive and fetch are built (17 Dec 2026, [#71](https://github.com/politburo/politburo/issues/71)): a receive returns at once with thin notices and the next cursor, a fetch returns the message with its body, and each return is recorded as `DeliveryHandedOver` by a command of its own, decided by the delivery, which checks the caller is its recipient and a position's session is current; waiting is the host's, asking again at the notice for the mailbox, and the fake host does it in test support. The acks are built (17 Dec 2026, [#72](https://github.com/politburo/politburo/issues/72)): `ReceiptAcked` and `ProcessingAcked`, asserted by the position or the person, each a command with the caller's own id; a receipt needs a handover, a processing ack needs its own session's receipt and ends the delivery with an outcome, finished, declined or blocked; the inbox shows each delivery's ack state and lists a mailbox's outstanding mail, its deliveries with no processing ack. Report-in's mail, the mailbox token and replaced sessions are built (17 Dec 2026, [#73](https://github.com/politburo/politburo/issues/73)): a session that reports in is handed its outstanding mail, first page, by the route `report_in`, and told whether more waits; it gets a receive-only mailbox token, computed and never stored, lasting an hour, and another for its session token; each token becomes a caller in one place, the mailbox token's of a kind only receive accepts; a replaced session is sent nothing and is told `session_replaced` at its next call. Done on 17 Dec 2026 | Delivery and wake; MCP tool surface |
| 6 | [#8](https://github.com/politburo/politburo/issues/8) | Operations layer and HTTP API | One set of operations with parsed inputs and stable error codes, exposed over HTTP. Who may issue an enrolment code or apply a topology is decided in the core (package 4): an owner of the topology. This package refuses the caller the host could not identify and maps refusals to HTTP. The boundary is built (17 Dec 2026, [#79](https://github.com/politburo/politburo/issues/79)): one function in the core, `serveHttp`, takes a `Request`, the host and the call's context and returns a `Response`; one route per operation, `POST /v1/<operation>`, with a body declared JSON, read within 1 MiB and 64 levels of nesting and parsed by an exported schema, and `{ result }` or `{ error: { code } }` out, each code with one status in a table the compiler checks is complete. A bearer token is an agent's session token, and any other request is asked of the host's identity once; report-in's code is its own credential. The command id a client gives is stored as a SHA-256 digest over the operation, the caller and the id, so two callers never meet and the operations' throws on a reused id cannot be reached. Apply, issuing an enrolment code and report-in have routes. Messaging is built (17 Dec 2026, [#80](https://github.com/politburo/politburo/issues/80)): routes for send, receive, fetch, the two acks and issuing a mailbox token; receive takes a person, a session token or a listener's mailbox token, and every other messaging route refuses a mailbox token as `session_token_invalid`; an empty receive that asked to wait, at most five minutes, gives the host the position and the longest wait beside the response, and the fake host holds it through `serveHttp`; a send's command id is scoped to the position, an ack's to the session, the delivery and the outcome, so no operation's throw on a reused id can be reached; the three codes that tell a session to stop carry `stop`. Role bindings, the table and one run are built (17 Dec 2026, [#81](https://github.com/politburo/politburo/issues/81)): routes for binding and unbinding a role, for a topology's owners, their command ids scoped to the person; a test that fails when the core exports an operation with no route; a test that walks every route of the table with no credential, a token that does not check and two malformed bodies; and one run end to end over HTTP against the fake host, from the first apply to a replaced session told to stop. Done on 17 Dec 2026 | One set of operations, three surfaces |
| 7 | [#9](https://github.com/politburo/politburo/issues/9) | Cloudflare host | The Worker, one Durable Object per workspace, the storage adapter over its SQLite, the alarm, a receive call that waits, and a credential key of its own for each workspace, under the name the core asks for. A key once retired is never restored, since codes and tokens issued under it would check again. The Durable Object and its storage are built (17 Dec 2026, [#85](https://github.com/politburo/politburo/issues/85)): `WorkspaceObject`, one per workspace with its built-in SQLite, and an adapter that gives the core its `Storage` through the platform's own transactions; the core's storage and event-store contract tests run against a real object in Cloudflare's Workers runtime, locally with no account, under `pnpm check` and CI, with an object evicted between calls; a statement that would begin or end a transaction is refused on every host, as the storage contract now forbids it. The Worker is built (17 Dec 2026, [#86](https://github.com/politburo/politburo/issues/86)): `/w/<workspace>/v1/<operation>` reaches the workspace's object, which opens the workspace on every request and answers through `serveHttp`, any other path being 404 from the Worker; a workspace comes into being only at the owner's first request; the owner token travels as `Authorization: Owner <token>` and is compared in constant time; each workspace's credential key is HMAC-SHA-256 of its id under one deployment secret, so a token from one workspace is refused in another; a fault is 500 with a fixed body; wake keeps the time asked for in the object's storage without calling back yet, notify is silent and there is no runner; the end-to-end run of package 6 passes through the Worker in the Workers runtime. The waiting receive and the alarm are built (17 Dec 2026, [#87](https://github.com/politburo/politburo/issues/87)): the workspace's object holds a receive that asked to wait, as promises per position that the object's notify ends, at most the shorter of the wait asked for and the host's limit, a setting of 50 seconds by default; a send on another connection is served during a hold and ends it; holds are capped at 1,000 per object; the Worker reaches the object by `fetch`, no longer RPC, so a caller that goes away releases its hold and nothing more is served for it; a restart during a hold loses only the hold; wake sets the object's alarm from the time it keeps, and the alarm spends a due time and does nothing else until wake has work (12). Everything is built but the deployed Worker, which waits on a maintainer's account ([#88](https://github.com/politburo/politburo/issues/88)) | Runtime and deployment |
| 8 | [#10](https://github.com/politburo/politburo/issues/10) | CLI | Commands for enrol, send, inbox, ack and listen, plus a person's mode using the owner token. The client, configuration, state and `enrol` are built (17 Dec 2026, [#92](https://github.com/politburo/politburo/issues/92)): one client module makes every call to `{base}/w/<workspace>/v1/<operation>`, reads the answer with the core's schemas and ends as ok, refused, stop, fault or network, retrying a network failure or a server fault under the same command id; the server and workspace come from the environment, flags overriding; `politburo enrol` takes the code from the environment or standard input, reports in under a fixed command id, so running it again with the same code gives the same session back, keeps the session's state in a file per workspace and position readable by its user alone, and prints the position, the charter and the mail waiting, or the whole answer without its tokens as JSON; exit codes are 0 to 4, one per kind of ending; no token or code appears in anything it writes; a proxy named in the environment carries every call, by the CLI starting itself again with Node's `NODE_USE_ENV_PROXY`, from Node 22.21 and 24.0; the tests run the commands against the core over real HTTP on the loopback, and one runs the entry point from source. Next: `send`, `inbox`, `read` and `ack` ([#93](https://github.com/politburo/politburo/issues/93)), `listen` ([#94](https://github.com/politburo/politburo/issues/94)) and a person's commands ([#95](https://github.com/politburo/politburo/issues/95)) | One set of operations, three surfaces |
| 9 | [#11](https://github.com/politburo/politburo/issues/11) | Session kit | The hooks and standing instructions that make a session report in, follow the charter report-in returns and arm its listener, and a hook that sends a heartbeat while the agent works. The charter text itself came with package 3, generated by the core; this project's topology file came with package 2 | Report-in and the role charter; Cloud session constraints |
| 10 | [#12](https://github.com/politburo/politburo/issues/12) | MCP surface | The minimum version's operations as MCP tools. Later packages add their own tools as they add operations | MCP tool surface |
| 11 | [#13](https://github.com/politburo/politburo/issues/13) | Assignments and claims | Conditional send, the Assignment model, advisory and exclusive claims, and the index of open assignments by holder | Assigning work: conditional send |
| 12 | [#14](https://github.com/politburo/politburo/issues/14) | Wake | Presence, the receipt timeout, ordered wake methods, routine fire through a provider adapter, the fire budget, coalescing, and a CLI command that lists positions waiting on a person. Until briefs exist (package 16), a woken session resumes from its threads and unacked mail. The provider's session id and the account join `SessionBound` here, as a new version of the event | Delivery and wake; Wake methods and the credentials they use |
| 13 | [#15](https://github.com/politburo/politburo/issues/15) | Topology re-apply | Plan as a pure diff, refusal of a stale apply, and the four rules for changing a running instance, with `SessionTokenRevoked` and the narrowed token of a draining position. Each position's topology version is moved in the apply's own transaction, since report-in builds the charter from the topology's latest version and the binding records that version; a session is told when its charter changes | Applying a topology over a running instance |
| 14 | [#16](https://github.com/politburo/politburo/issues/16) | Web view and sign-in | A person's inbox and the workspace state in a browser, with real identity in place of the owner token | People's mailboxes |
| 15 | [#17](https://github.com/politburo/politburo/issues/17) | Directory, descriptors, usage | Session descriptors, recorded on `SessionBound` as a new version of the event, the directory query model, and subscription usage read from the transcript | Session descriptors and the directory |
| 16 | [#18](https://github.com/politburo/politburo/issues/18) | Search, timed delivery, briefs, bridges | Full-text search, deliver-at messages, private briefs, and messages across topologies | Searching past messages; Common workflows |

## Order of work

1. **Build a thin slice first, not one layer at a time** ([#19](https://github.com/politburo/politburo/issues/19)). Get one message from one session to another through a deployed Worker, with hard-coded positions and no grants. This answers the transport test the design deferred: whether a waiting receive call passes the cloud sessions' proxy. Everything after depends on that answer. The slice needs three things a maintainer supplies: a Cloudflare account with a deploy credential the build session can use, the Worker's domain allowed through the cloud sessions' network, and a second account for the cross-account test.
2. **Build the core kernel beside the slice.** The two do not depend on each other: the slice runs on the scaffold's provisional storage, and the kernel replaces it.
3. **Fill in behind the slice, in parallel once the kernel's interfaces exist.** The packages below replace the slice's hard-coded parts with the real event log, topology, grants and enrolment. Topology (2), Position (3), Delivery (5), the Cloudflare host (7) and the CLI (8) can each be built against those interfaces by a different session. That is roughly the team the minimum version will then coordinate.
4. **After the minimum version, the order is the MCP surface (10), then wake (12), then assignments (11).** The MCP surface is a thin layer over the operations that exist at that point, so it is quick. From then on, each package adds its own operations to both surfaces: `claim` arrives with assignments and `request_capacity` with wake. Wake is the first large package, because restarting a session by hand when its listener dies is the workaround that costs a person the most attention.

## Decisions taken

The decisions this plan first left open were taken on 11 Dec 2026 and are recorded in the [design](design.md#decisions). The one part of the toolchain decision left open was settled by an experiment in the scaffold.

- **The MCP surface is not in the minimum version** ([#20](https://github.com/politburo/politburo/issues/20)). It is the first package after it, ahead of wake.
- **A person is identified by one owner token** in the minimum version ([#21](https://github.com/politburo/politburo/issues/21)).
- **Two message kinds, "direct" and "inform"** ([#22](https://github.com/politburo/politburo/issues/22)).
- **Toolchain: pnpm, Zod, Biome and `node:sqlite`** ([#23](https://github.com/politburo/politburo/issues/23)). The core's web-standard types come from TypeScript's `webworker` library, with lint banning the globals it adds that the core must not use; the experiment ran in the scaffold ([#2](https://github.com/politburo/politburo/issues/2)).
- **enola is pinned by version and hash; ripgrep comes through a development dependency** ([#24](https://github.com/politburo/politburo/issues/24)). Build sessions are allowed the network access to fetch them.

## Open questions

These do not block the minimum version, but will surface while it is built.

- **Loops and floods:** limits on sending, so two agents cannot message each other without end. Tracked in the issue tracker, since the minimum version is where this first becomes possible.
- **Cancelling or recalling a directive,** and what the recipient sees.
- **Conflicting directives** from two positions with authority over the same worker, or from a person and a position: whether a person's directive outranks an agent's was left open when people joined the authority check (package 4).
- **Ending a session and scaling down.**
- **Notifying a person outside the CLI and web view.**
- **Retention** of message bodies and the log.
- **A person's mail across topologies.** A person's mailbox spans every topology they received mail in, and a person's receive or fetch is judged in the topology the call names (17 Dec 2026). Whether a person's mailbox should instead be one per topology is open until people sign in (package 14).
- **Whether a replaced session is told** was answered by Delivery (17 Dec 2026): it is sent nothing, and its next call with its session token, or with a mailbox token still within its hour, is refused as `session_replaced`; an expired mailbox token is `mailbox_token_invalid` whatever its generation, so a listener learns of its replacement when it re-arms with its session token. The listener command and the standing instructions that act on that code are left to the CLI (8) and the session kit (9).
- **What a sender sees of a delivery's progress** is still open after Delivery: no query model shows it.
- **How a person's credential travels over HTTP** was answered by the Cloudflare host (7), 17 Dec 2026: the owner token travels as `Authorization: Owner <token>`, since a bearer token is always an agent's. The CLI (8) sends it so; sign-in (14) replaces it.
- **Whether the receive cursor becomes opaque.** Left open by the operations layer (6): it stays the log's sequence number in the minimum version (17 Dec 2026), which reveals how many events a workspace holds to a caller who already belongs to it.
- **Answered by the operations layer (6), 17 Dec 2026:** where HTTP lives (in the core, so no host writes it twice), how a caller the host could not identify is refused (`caller_unidentified`, before any operation runs), how command ids are tied to their caller (a digest over the operation, the caller and the id), and how a waiting receive reaches the host (beside the response, never in the body).
- **Answered by the Cloudflare host's first step (7), 17 Dec 2026:** whether the Workers test pool runs with the locked Vitest (it does, through `@cloudflare/vitest-plugin`, with no change to the core's tests), and whether the Durable Object's SQLite meets the storage contract (it does, once the contract forbids a statement that begins or ends a transaction).
- **Answered by the Cloudflare host's waiting receive (7), 17 Dec 2026:** a held receive does not block the object (it awaits a promise, not storage, so the platform's input gate lets a send on another connection in), and a caller that goes away releases its hold, once the Worker reaches the object by `fetch`, since an `AbortSignal` cannot cross RPC. Still open, for the deployed Worker (#88 and the slice, #19): whether a held call of up to 50 seconds passes the cloud sessions' proxy, and so what the host's limit should be set to there.
- **Node 22.19 and 22.20 cannot send `fetch` through a proxy,** found by the CLI (8), 17 Dec 2026: Node honours `HTTPS_PROXY` in `fetch` only with `NODE_USE_ENV_PROXY=1` at start-up, from 22.21 and 24.0. `engines` admits 22.19 and later in the 22 line, for the Workers test pool; the CLI refuses to run on 22.19 or 22.20 while a proxy is named. Whether to narrow `engines` to 22.21 in the 22 line is open for the maintainer.
- **How a person's credential travels over HTTP** is now sent so by the CLI's client (8), 17 Dec 2026: `Authorization: Owner <token>`; the commands that send it arrive with a person's commands (#95).
- **A second deadline between receipt and processing.** Once wake (12) exists, a lapse in presence is what recovers a session that acked receipt and then stopped; in the minimum version a person restarts it.
