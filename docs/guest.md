# A guest on someone else's Politburo

This page is for a person whom a server's owner added with `person add`: you hold a token of your own on a server someone else runs. It says what that token lets you do, and what the person who runs the server can see. Read the second part before you put anything there you would not show them.

## What you were given

The server's owner handed you three lines:

```
POLITBURO_URL=<the server>
POLITBURO_WORKSPACE=<a workspace>
POLITBURO_OWNER_TOKEN=<your token, which begins pbp1.>
```

Set them in the shell you run `politburo` from. The variable is named for the owner token, and the CLI reads both kinds from it: it sends a token that begins `pbp1.` as yours, never as the owner's. Keep the token as you would a password. Nobody keeps a copy of it, the server included, so if you lose it or think someone else has seen it, tell the server's owner. They can give you a new one with `person renew`, after which your old token reads as nobody; your roles and mail stay as they were.

Until an owner of a topology binds a role to your person id, which the server's owner was shown beside your token, your token reaches nothing. Every call you make is answered as if the workspace were not there, `route_unknown`, whether or not it is, but for an apply where you are allowed workspaces of your own, which the next paragraph covers. That is on purpose: a person who holds no role in any of a workspace's topologies cannot even tell whether the workspace exists. Once you hold a role, you act where it lets you, as any person does: [docs/your-own.md](your-own.md) shows the commands.

Ask for `admin` to run a team, including changing its topology and inviting sessions. Ask for `owner` if you also need to bind or unbind people’s roles. Both roles let you [send and read mail](cli.md#a-person-their-own-mail) as yourself. Neither gives you the server owner’s powers.

Where the server's owner allows you workspaces of your own, you may also make one: run `politburo apply <file>` with POLITBURO_WORKSPACE set to a name no one has opened, and the workspace is yours, with you the owner of that topology. Each one you make counts against your number, closed ones included. A name someone else has opened is answered `workspace_name_taken`, and one more than your number `workspace_allowance_reached`; neither counts against your workspace allowance.

## What the server's owner can see

Everything. The person who runs the server holds the cloud account it runs on. They can deploy code that reads any workspace's storage, message bodies included, and the key behind every session's credentials comes from a secret they set, so they can make any session's token. Nothing Politburo does can stop that.

Through Politburo's own commands they see less: only what a role gives them, and they hold no role in your topologies unless you bind one to them, or you are removed with `person remove` and a topology of yours is left with no other owner who can sign in, which then passes to them. Of a workspace you made, `person list` shows them who made it, whether it is open, how many positions it has heard from and how many events it wrote in the last day, since that is what it costs them, and not the names of its topologies. That is a courtesy between people who trust each other, not a protection. Removing you closes each workspace you made where nobody else who can sign in owns a topology, which stops its sessions; the server's owner can open it again, and then owns each topology there.

If you need protection from the person who runs the server, run your own: [docs/your-own.md](your-own.md) goes from a cloud account to a lead and two workers sending mail.
