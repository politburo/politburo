# Authority: an example policy

Part of [the design](../design.md).

In this example the supervisor is the only agent that directs workers, the lead directs the supervisor, and a person whose role holds a grant to direct them outranks both.

```mermaid
flowchart TB
  ops["Operators (people)<br/>direct only by role grant"]
  lead["Lead<br/>scope, design, clearances"]
  sup["Supervisor<br/>timing, merges"]
  workers["Workers<br/>one unit of work each;<br/>report to the supervisor, direct no one"]
  ops -->|directs| lead
  ops -->|directs| sup
  lead -->|"directs: priorities, rulings"| sup
  sup -->|"directs: timing, merges"| workers
  lead -.->|"reads, informs (optional)"| workers
```

*Only the supervisor directs workers; the lead directs the supervisor. A solid line means "may direct"; a dashed line means "may read threads and inform".*

The dashed grant is optional: whether the lead may also inform workers directly is a choice each deployment makes.

The right to message is kept separate from the right to direct, because work runs with the worker account's permissions. A copy-to lets the lead read a worker's thread first-hand while the supervisor stays the only voice the worker takes direction from.

The agents' part of this policy is three roles in the topology file. Each replaces or adds to the built-in roles described under "Topology as code"; the people's part arrives with role bindings.

```yaml
roles:
  lead:
    grants:
      - { may: direct,       over: team, to: [supervisor] }
      - { may: message,      over: team }
      - { may: read_threads, over: team }
  supervisor:
    grants:
      - { may: direct,  over: team, to: [worker] }
      - { may: message, over: team }
  worker:
    grants:
      - { may: message, over: team, to: [supervisor] }
```

The lead's `message` and `read_threads` grants are the dashed line. A deployment that keeps the lead away from the workers narrows both with `to: [supervisor]`.

Each role's charter in this example is generated from these grants and tested (16 Dec 2026): a worker's names the supervisor as the one who may direct it and the lead as one who may only message it, the supervisor's names the lead as directing it and the workers as directed by it, and the lead's names no one who may direct it.

**The check on a send** (built 16 Dec 2026). A pure function, `authoriseSend`, decides whether a sender may send a message of a kind to a recipient, from the grant set an apply recorded and the grants between people's roles and positions that every topology has built in. A sender is a position or a person; a recipient is a position or the holders of a person role. It is not a model: it reads no stream and appends nothing. The message's send decision calls it (16 Dec 2026), records the stamp it returns on the message and on each delivery, and stores nothing for a refused send. The check trusts the parties it is given, so the send reads a position's memberships from its loaded state and a person's roles from the topology's loaded role bindings, never from the request.

- **The message kind names the grant it needs.** A `direct` message needs a `direct` grant and an `inform` message a `message` grant. Neither implies the other, as in the grant set; a `read_threads` grant allows no send.
- **A union, with no deny rules.** A send is allowed when any one of the sender's holdings holds a grant of the needed kind that reaches any one of the recipient's holdings. A position's holdings are its memberships, roles in teams, with one entry today, as its state records it; a person's are the roles they hold in the topology; the holders of a person role hold that role.
- **People's grants are built in, not recorded** (16 Dec 2026). An `owner` may direct, message and read the threads of every position of the topology, and every position may message the topology's owners, which is how a position escalates to a person; no position may direct a person, and no grant reaches people from a person. They need no scope, since each reaches every position or every holder of a role, so there is nothing for an apply to resolve and nothing for replay to work out again: the grant set and `TopologyApplied` are unchanged, at version 1. Both lists sit in a `person-grants` concept folder that the check and the charter both read. Person roles declared in the topology file will be recorded in the grant set instead, as a new version of the event, when they arrive (package 14). An `admin`, designed on 28 Dec 2026 ([#526](https://github.com/politburo/politburo/issues/526)) with grants built in [#555](../decisions/555-admin-charter.md), holds the same three grants as an owner, and every position may message the admins too, as "An admin" under [People's mailboxes](mcp-tool-surface.md#peoples-mailboxes) says. [The version 3 writer](../decisions/556-admin-mail.md) accepts mail by and to admins.
- **One code path.** The recorded grants and the built-in ones are read as one list of grants, each saying whom it is held by and whom it reaches; a recorded grant reaches through the one reach rule below. Position and person parties go through the same search for the first sender holding that allows the send; there is no second check beside it.
- **One reach rule.** A grant reaches a role in a team when the team is in the grant's scope and, where the scope names roles, the role is among them. The charter and the check call the same function, in the grant set's folder, so what a session is told and what a send is checked against cannot drift. A property test over generated topologies shows they agree for every pair of memberships: a direct send is allowed exactly when the recipient's charter names the sender as directing it and the sender's names the recipient as directed by it, and an inform likewise against the message lists.
- **No special case for the sender's own role and team.** A position may send wherever a grant reaches, its own role and team included, as its charter lists them.
- **One topology.** Sender and recipient belong to the topology of the grant set, positions at its version. A recipient in another topology, a position or the owners of another topology, is refused, since bridges arrive with package 16; so an owner of one topology reaches no position of another. A grant set of another topology than the sender's, or a position at another version, throws: it is a caller passing the wrong set, or a position left behind by an apply, which re-apply (package 13) must never leave. A person's roles are not versioned with the topology.
- **One refusal.** Every refused send is `send_not_authorised`, carrying the grant kind that was needed. A person holding no role in the topology is refused like any sender with no grant.
- **The stamp** names the topology and its version (`topologyVersion`, as a position's events name it), who the sender acted as and the grant kind relied on. It is a discriminated union on `actedAs`: a position's names the membership it acted under (its team and role), and a person's names the person's id and the person role acted under. A position acts under its first qualifying membership. A person holding both roles acts as owner in either binding order. It is plain JSON, for Delivery to record on the message; the reference to the membership's own event joins it when memberships have events (package 13).

In the example above, each grant that allows a send is tested allowing one and, once removed from the set, refusing the same send; so is each grant of `topology/build.yaml`. People in the check are tested the same way: an owner directs and messages every position of `topology/build.yaml`, its lead, designer and reviewer message the owners and cannot direct them, and a person bound to no role sends nothing. A property test over generated topologies shows the check and each charter's lists of people agree, both ways between every membership and each of the two roles after an admin has been bound. It also checks each grant against the expected permissions independently of the charter.
