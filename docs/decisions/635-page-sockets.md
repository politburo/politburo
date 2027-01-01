# How can a page wait beside a listener? (#635 part 3)

Only the local test harness opens a [page socket](../../packages/host-cloudflare/src/page-sockets/page-sockets.ts). The Worker exposes no upgrade route and the page opens no connection. A Durable Object can transfer a WebSocket in a response to `fetch`. Trying the same response over ordinary RPC failed with a DataCloneError. The harness calls the workspace object's private path directly.

## What survives eviction

Each tab has its own hibernating socket, tagged `page:`. Position ids cannot contain a colon. A position lookup therefore misses pages and the all-position count skips them before examining receive deadlines. Page traffic makes no receive, heartbeat or presence entry. Incoming data closes a page. The only outgoing application frame is the word `changed`.

An upgrade requires the exact web origin, a current browser session and a role in this workspace. The attachment holds the internal random session row id, the person in this workspace and the expiry. The row id cannot sign anyone in. It never appears in a URL, log, frame or browser input. Two tabs of one session share the lookup key but close independently.

On a matching hint the directory checks the row, expiry and current identity binding. The workspace checks the role again. A single hint shares those checks across tabs of the same session. A missing grant or a failed check closes the affected socket without sending mail. An idle socket can outlast sign-out until the next use. No timer wakes it. Only a fresh authorised read supplies content. A reconnect needs that read even if no hint arrives.

## How many can wait?

The initial limit is ten page sockets per workspace, the largest cohort in the experiment. Each extra tab adds a socket and an authority check on upgrade. Ten distinct sessions can also require ten checks on a change. At capacity, discard expired attachments and refuse the newest request with 429 if still full. Keep every other tab and the independent 1,000 receive slots. A refused reader can refresh. Revisit the limit with measurements before enabling connections.

## How to repeat the measurement

From the repository root run the [Workers pool test](../../packages/host-cloudflare/src/page-sockets/page-sockets.test.ts).

```sh
POLITBURO_PAGE_SAMPLE=hour pnpm exec vitest run --silent=false --disableConsoleIntercept page-sockets.test.ts -t 'samples quiet'
```

Use `short` for a rehearsal with one workspace per cohort and five-second holds. The hour run uses separate groups of one, five and fifty workspaces, each at zero, one and ten tabs. Each workspace has one real held receive. The driver marks it as the Worker would and renews it on common five-minute boundaries. The object subtracts time spent checking mail from its reply. The measurement excludes CLI and public Worker forwarding costs.

The driver measures setup, silence and recovery separately. During silence only the listener driver contacts workspaces. The counters record first observed instances, method entries including nested calls, elapsed handler milliseconds, storage method calls, SQL statements and cursor rows. Handler times overlap. The directory is shared and counted separately. After silence close the holds, explicitly evict each workspace, deliver once, check each connected tab and make one authorised inbox read per workspace, including controls. Tests separately cover bursts, disconnection, refusal, lost access and reconnect.

Local eviction demonstrates resumption. The local runtime supplies neither natural sleep nor awake duration. The deployment lead must measure both before enabling automatic connections.
