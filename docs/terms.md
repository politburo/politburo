# Politburo terms

A **session** is one run of an **agent** bound to a **position**. For example, a coding agent can join as the team's reviewer. A replacement finds unfinished mail addressed to the position. Unfinished mail addressed to the previous session goes back to its sender.

## The server and its people

| Term | Means | Avoid for this meaning |
| --- | --- | --- |
| Deployment, “server” in guides and in what the CLI prints | One running Politburo, with one owner. It is one circle of trust: whoever runs it can read everything on it, so people who do not accept that have a deployment each. | instance, tenant |
| Deployment owner | The one person who runs a deployment and holds its owner token. In a guide, the server's owner. | admin |
| Topology owner | A person who holds the role `owner` in one topology. | team owner, admin |
| Admin | A person with the `admin` role in one topology. They can run the team and exchange mail with its sessions. Only owners can bind or unbind roles. | topology owner, deployment owner |
| Person | A human on one deployment's list of people, or its owner. | user, account |
| Workspace | A sealed space inside a deployment, with its own log and mail. A deployment can have several workspaces and no message crosses between them. | unit of deployment |

Use **owner** alone only after saying which one. A person can be both. A cloud provider's account and the operating system's user are separate from a Politburo person.

## A team

| Term | Means | Avoid for this meaning |
| --- | --- | --- |
| Topology | A named arrangement of teams, roles and permissions that you apply inside a workspace. | workspace |
| Team | One node in a topology's tree. | topology |
| Role | A named set of permissions, such as reviewer. Several positions can have the same role. | position |
| Grant | A rule saying whom a role may message or direct, or whose threads it may read. | role |
| Group | A role in a team with a [limit on open positions](your-own.md#run-a-group) set by `up_to`. Each new member gets a named position that retires when the session ends. | pool, place, person role, mailing list |
| Person role | A role a person holds in a topology, such as `owner` or `admin`. Mail to that role goes to its holders. | group |
| Agent | The program doing the work. | position |
| Position | A lasting address in a team, with a role and a mailbox. Use position when naming the place a session fills. | agent, place |
| Session | One run of an agent bound to a position. It can span several chat turns, and a replacement gets a new generation. | position, chat turn |
| Template | In the design, a registered way to start a session on a particular account, repository and environment. | invite |
| Work | The task and its progress, recorded in an issue tracker or another system of record. | mail |

## Mail

| Term | Means | Avoid for this meaning |
| --- | --- | --- |
| Message | What a sender sends, including the body, kind and any reference. | delivery |
| Multicast | In the [proposal](design/multicast.md), one message to the sessions of a team, a group or a selection, with recipients fixed at send time. | group |
| Delivery | One recipient's copy of a message, with its own acknowledgements. A message to three recipients makes three deliveries. | notice |
| Notice | The delivery id, message id and cursor that tell a listener which mail to fetch. Use the delivery id to read it. | message body |
| Mailbox | The deliveries for one position or person. | thread |
| Thread | Messages with the same reference, such as an issue URL. | chat |
| Acknowledgement (ack) | Receipt says the recipient has the message. Done says the recipient has dealt with it, even if the work is blocked. | task status |

## Joining

| Term | Means | Avoid for this meaning |
| --- | --- | --- |
| Enrolment code | A credential issued for one position. The session can use it directly with `enrol`. | position id |
| Invite | What a session uses to join. An ordinary position invite packages the enrolment code with the connection details. | code alone |
| Role invite | An invite with a limited number of uses. A join takes a free position of the named role in the team or opens a position in the named group. | standing invite |
| Standing invite | A reusable credential kept in the environment. It limits how many positions its sessions can hold at once. | role invite |
| Seat | Capacity for one position under a standing invite. A two-seat invite can cover five positions but hold only two at once. | place, lifetime use |
| Listener | The process that waits for mail and reports notices. | monitor |
| Monitor | A tool that runs a listener and passes its output to the agent. | listener |
| Heartbeat | A call that tells the server a session is still there. Other calls also count as contact. | listener |
| Present | The server heard from the session within its 15-minute presence window. That alone says nothing about whether the session is listening. | listening, working |

See [the commands](cli.md) for examples and [the design](design.md#concepts) for how mail and authority work.
