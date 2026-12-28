# Standing invites

Part of [the design](../design.md).

**A standing invite** (designed 28 Dec 2026, [#483](https://github.com/politburo/politburo/issues/483) part 1; nothing of it is built, and nothing is to be built until the owners approve this design). An invite today is used once and lives a week at most, which suits a person who pastes a prompt. It does not suit a harness whose machine may be wiped between turns: the home that kept the session is gone, and a person has to make and paste a new invite each time. A standing invite is made once by an owner and put in an environment's settings, and a session there joins, and joins again after a wipe, with nothing pasted.

## Two ways to hold it, one way to use it

Some environments give a program an environment variable's value. Others give it only a placeholder, and their network proxy puts the real value into a request to a host the person allowed, so the agent never sees the secret. One design serves both, because the CLI treats the value the same way in each.

- **The secret is one opaque text in a variable of its own,** `POLITBURO_STANDING_INVITE`. The CLI reads it into a `Secret` at once and never parses it, measures it, hashes it, compares it, prints it or keeps it in the home. It refuses only a variable that is unset or empty, and sends anything else as it is, so a placeholder goes out unchanged for the proxy to fill. A text the server cannot check is refused by the server, as any credential is.
- **The server, the workspace and the topology are not secret,** and come from the variables that name them today, `POLITBURO_URL`, `POLITBURO_WORKSPACE` and `POLITBURO_TOPOLOGY`. All three must be set for a standing join, since the secret carries nothing the CLI can read. So a standing invite is not wrapped in the `pb1.<payload>.<code>` envelope a pasted invite has: that envelope needs the CLI to read its payload.
- **The secret travels in one named place, `report_in`'s credential field, and nowhere else,** in the JSON body beside the command id, as a code travels today. The owners' test on #483 (28 Dec 2026, in an environment that gives a program only a placeholder) found that its proxy puts the real value in wherever the placeholder stands, in a header, the body or the address, and that a program there sees a text of the form `__SECRET[codex_secret_<hex>]__`; so the CLI accepts any text at all in the variable, square brackets included. Whether other harnesses' proxies fill the body is not known, so nothing here depends on the body in particular: a harness found to fill only headers would get one header as the one place, in a later version of the route. The server reads the field as a `Secret`, and no log line, stored outcome or refusal ever holds it.
- **The secret is kept out of every other field the server keeps.** Since a proxy fills the placeholder anywhere in a request to our host, an agent that writes it into a message's body, a subject, a reference or any other text sends the real secret, which the server would store and hand to a recipient. So a standing invite's text carries a mark the server can find, a fixed prefix, `pbsi_`, before the id and its HMAC, and every route that keeps text a caller gave refuses a request whose text holds the prefix, anywhere, as `standing_invite_in_text`. The check needs no secret and keeps none: it looks for the mark, not for a valid invite, so it refuses a forged or revoked one as well, and the refusal keeps no value the request gave, as every stored refusal does since #403, and names the field but never echoes its text. `report_in`'s credential field is the one place the mark is read as a credential. The same leak holds for any other secret a person allows for our host, which the server cannot know, so the session kit's page says to allow our host for this secret alone.
- **The two kinds differ in what they risk,** which the session kit's page says when it says how to set each up. Where the program sees the value, anything that runs in the environment can read it and carry it elsewhere, for as long as the invite lasts. Where only the proxy holds it, nothing can carry it out, but anything that runs in the environment can still join through the proxy, to the host the person allowed. In both, the invite admits only the positions it covers, and an owner sees every join and can revoke it.

## A kind of credential of its own

A standing invite is a new kind of credential beside the role invite, not a new version of it. The two live differently: a role invite counts its uses, takes only a free position and lasts a week, while a standing invite has no count of uses, takes a position back from a silent session of its own, lasts months and is revoked. A new version of `RoleInviteIssued` would make every role invite already issued read as one or the other, and each decision of the role invite would grow a branch for the other kind.

- **It is a model of its own,** `StandingInvite`, in the stream kind `standing-invite`, with its id made by `idConstructor`. Its text is computed, never stored, as an enrolment code's is: the mark `pbsi_`, the id, a dot, and an HMAC under the credential key over the kind, `standing_invite`, and the id. A text of another kind, checked as this kind, is refused, so a role invite or an enrolment code is never read as a standing invite.
- **It covers either one position, or a role in a team up to a number of positions the owner gives,** its seats. The positions it covers are recorded when it is issued, the first of the role's positions in the order of their keys up to that number, as the role invite records them, so that redeeming can declare their streams before it loads anything. An apply that adds positions to the role later does not reach it, and an owner issues a new one.

## Which position a join takes

One rule, the same for an invite to one position and for one to a role:

1. **A free position the invite covers.** Free means what it means for a role invite: created, not draining, not retired, and with no binding now.
2. **Else a position whose current session joined by this same invite and has not been heard from for the presence window,** `PRESENCE_WINDOW` and its granularity, as `presenceOf` judges it. Of several such, the one whose last contact carried the same session link as the join takes first, so a session coming back gets its own seat and that seat's position mail; then the one heard from longest ago. The new binding replaces the silent session.
3. **Never a position whose session is present, draining or retired, nor one whose current session joined by another credential,** an enrolment code, a role invite or another standing invite. With nothing left by 1 and 2, the join is refused as `standing_invite_no_position`, and the refusal says when the earliest session of its own falls silent, so the CLI can say when to try again. With every covered position retired or gone, it is `standing_invite_outdated`.

The presence a join reads comes from `last_heard`, which is no fact of the log, so the event records what the decision found: the position, and, when it replaced a session, that session's generation and the instant it was last heard from. Replay never reads presence again.

**A session told it was replaced by a standing join does not join again unless it is told to,** like any session. Two sessions told to join one seat therefore do not take it from each other in turn: the second is refused while the first is present.

## What limits it

- **An owner revokes it at any time,** and says what becomes of the sessions that joined by it: they end, or they stay until they leave. A revoked invite admits nobody new.
- **It expires** 90 days after it is made unless the owner gives another lifetime, from a minute to 365 days. That it has expired is a conclusion from its expiry instant, judged at each join; no event records it.
- **An owner's list of positions says which sessions joined by it,** and an owner can list the standing invites of a topology with their positions, expiry, last use and whether they were revoked, never their text.
- **A session joins by it only when it is told to.** Every session in that environment sees the variable, so its being set starts nothing: the session-start hook never joins on its own. A person, or a prompt a person wrote, tells a session to run `politburo join --standing`, which reads the variable and the three settings.
- **Which roles may be given one.** The holder of an invite to a lead's position could direct a team, so an invite to any role that holds a `direct` grant needs the owner to say so when issuing it, and covers one position only. An invite to a role with no `direct` grant needs neither.

## Events and who asserts them

Each is version 1 unless it says otherwise, and each comes in a change of its own before the code that writes it.

- **`StandingInviteIssued`, asserted by the person who issued it,** records the topology, the team and role or the one position, the positions recorded, the expiry instant, the issuer, and whether the owner allowed a role that may direct. Issuing is judged as a role invite's is, `standing_invite_not_owner` first and then the role, the seats from 1 to the number of positions, and the lifetime.
- **`StandingInviteRedeemed`, asserted by the control plane,** records the position taken and, for a seat taken back, the generation it replaced and when that session was last heard from. Its time is the invite's last use.
- **`StandingInviteRevoked`, asserted by the person who revoked it,** records who did and whether the sessions that joined by it end or stay.
- **`SessionBound` version 4** widens `boundBy` with `{kind: "standing_invite", id}`. Its upcaster from version 3 copies every field, since version 3 could name no standing invite.
- **`SessionUnbound`, asserted by the control plane, in the position's stream,** ends a session without binding another, for a revoke whose sessions end and for an owner's command that ends one session, such as a copied one. It is the release #126 asks for, built once for both: the position is free again, the session's tokens are refused, its own mail goes back as a replaced session's does, with a reason of its own in a new version of `DeliveryReturned`, and the position's mail waits for its next session.

A revoke whose sessions end reaches several position streams, so it is a policy, events to commands, as the handler rules require of a write across streams: the revoke appends to the invite's stream, and the policy asks each position whose current binding names the invite to unbind it.

## A retry, and a home that was lost

A join goes under a command id, as every report-in does. The CLI cannot key that id by the secret, which it never reads, so it keeps one id for standing joins per server, workspace and topology in the home, made before the first call and kept until the server answers or refuses. The server scopes the id to the invite it checked. A retry under the same id returns the position that id took, while that binding is still current; once a later session replaced it, the retry is told so, as an old code's is.

A home that was lost took its id with it. The next join makes a new id, and the server cannot tell it from any other join, so rule 1 and rule 2 decide: the session takes a free seat or, after the presence window, its own seat back. Within the window the join is refused with the time to try again. The one cost is a join whose answer was lost with the home, where the server bound a seat the session never heard of: in an invite with seats to spare, the next join takes another seat, and the first stays held until it falls silent and a later join takes it back.

## A session that knows its harness's own id

A harness may give a session its own id for the conversation, and the session link that last contact carried holds it. That id is not a secret: an owner's list shows it, and it is in every link to the conversation. So it may not let a session take its own position back before the presence window has passed, or anyone holding the invite and a link could take a working session's seat. It only chooses among the seats rule 2 already allows. If a harness one day gives a proof of the id that the server can check, that proof could let a session take back its own binding, the same session, before the window; nothing here stands in its way.

## A home that is copied

A harness may publish an environment by taking a snapshot of a machine's whole filesystem, and start every later task from that copy (the owners' finding on #483, 28 Dec 2026). If a session joined on that machine, the copy holds its home, `~/.politburo` with its session token, and every task started from it holds the same sign-in: each could read the position's mail and send as it, and the server could not tell them apart by the token. This holds for every kind of credential, not only a standing invite.

- **Nothing in a token can stop a copy without costing an honest session,** since a copy is the same bytes. Rotating the token at each call would catch a copy's next call, but also an honest session whose answer to a rotation was lost, which then loses its place after a resume or a move; and it would add a write to every call. So the design does not rotate tokens, and stops a copy in the CLI and shows one at the server.
- **The CLI uses a kept session token only under the harness id it joined under.** The home already keeps, for each position, the harness's session id that the hooks bound it to (#163). A command that finds a kept token whose harness id is not the current one does not use it, and says the home looks copied: a task from a snapshot has an id of its own, while a resume, a compaction and a cloud session's move to a new machine keep the conversation's id, so an honest session keeps its place. A session that joined by a standing invite then joins again, when told to, by the rules above; any other is told to ask for a new invite. A home that keeps no harness id for the position, one kept before #163 or joined where no hook ran, uses its token as today. This is a guard for honest copies, not against a hostile program, which can read the token and send it anyway.
- **The server shows two machines on one session.** Each call carries the session link (#309), which `last_heard` keeps. When calls under one generation carry two different links within the presence window, the owner's list of positions shows the session as used from two places, with both links, and the owners are told once, through the host's `TellPeople`. A link is not secret, so this shows a copy and never decides anything: no binding is ended by it.
- **A standing invite's session needs no token on disk to keep its place,** since the invite in the environment joins it again. It still keeps one, since joining again without it would wait out the presence window for its own seat, and in the home as today, since where a snapshot does not reach differs from one harness to another. The kit's page names a folder per harness where that is known.
- **The session kit's page tells a person** to publish an environment from a machine where no session has joined, or after removing its `~/.politburo`, and how to end a sign-in that was copied: an owner ends it with a new invite for the position, whose new generation refuses every earlier token, as today, or, for a standing invite, by revoking it with its sessions ending, or with the owner's command that ends one session, which `SessionUnbound` gives.

## What a removed person leaves behind

A standing invite carries its issuer's authority. A join checks that the issuer still owns the topology and still counts, as the takeover of #470 judges it, and is refused as `standing_invite_issuer_gone` when not. So removing a person stops every standing invite they issued from admitting anyone, with no event of its own, and the sessions that joined by them stay, in a topology whose owner the takeover made sure of, who can revoke the invite to end them. The removal's preview lists those invites.

## How it fits a mailbox that belongs to a session

[#332](https://github.com/politburo/politburo/issues/332) proposes that a session joins a seat, does its work and leaves the seat, that its mailbox dies with it, and that the seat does not. Its first step, #360, is built: mail may be sent to one session of a position, by its generation, and goes back to its sender, saying whether the session took it, when a later session is bound. A standing invite changes neither, and neither has to be undone for the other:

- **A join by a standing invite is a binding like any other.** It makes a new session, a new generation, with tokens of its own. It does not carry an earlier session's identity across, since the control plane cannot tell the same conversation from another that holds the invite.
- **So the mail splits as #360 says.** The position's mail waits at the seat for the session that comes back. Mail to the session that lost its home goes back to its sender, saying whether it was taken, and a sender who still needs it sends it to the new session.
- **#332's rule that silence does not end a session holds.** A silent session is ended only when another session takes the position it holds, which #332 lists as one way a session ends, and rule 2 is such a taking, limited to sessions of the same invite.
- **When #332's groups come,** a role with a ceiling and no numbered seats, a standing invite to a role in a team becomes an invite to its group: its seats are the ceiling #332 says bounds an invite, rule 1 takes a free place, and rule 2 ends a silent session of its own to make room. Nothing in the invite names a numbered position for the session.

## The parts that build it

Each a sub-issue sized for one pull request, after the owners approve this design:

1. The events of the standing invite, `SessionBound` version 4, `SessionUnbound` and the new version of `DeliveryReturned`, in changes of their own.
2. The model: issue, redeem by the rule above, revoke, and the policy that ends sessions, in the core with its tests.
3. The routes: `report_in` taking the standing invite in its credential field, the refusal of its mark in every other kept text, the owner's list of standing invites, and the owner's list showing a session used from two places.
4. The CLI: the guard that uses a kept token only under the harness id it joined under; `issue-code --standing`, which prints the four settings for an environment and the line that tells a session to join; `join --standing`; `standing-invites`, the owner's list; and `revoke-invite`.
5. The session kit's page for each kind of environment, and the recorded run the issue asks for: a session in each kind joins, loses its home and joins again at the same position with its mail waiting.
