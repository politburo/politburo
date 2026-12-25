import { afterEach, describe, expect, it } from "vitest";
import { DRAIN_ENDS_BY_HEADER, DRAIN_HEADER, DRAIN_LEFT_HEADER, DRAIN_READS } from "../../src/http-route/http-route.ts";
import { drainingWorker } from "./draining-session.ts";
import { type LoopbackServer, loopbackServer } from "./http-server.ts";

// The loopback server holds a receive as the fake host does, and the CLI's
// tests read it as they would a deployed host. Given a draining session whose
// drain has a limit, when its listener's receive is held until the wait runs
// out, then the answer says the time left when it is sent, as the Cloudflare
// host's does by serving the request a last time (#362).

/** When the drain is given and the hold begins: the world's own time. */
const START = 10_000;
const DRAIN_ENDS_BY = 1_000_000;
const HELD_FOR = 30_000;

let server: LoopbackServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("the loopback server's held receive", () => {
  it("says a draining session's time left as of the answer, not of the hold's start", async () => {
    let clock = START;
    let endHold = (): void => {};
    let holds = 0;
    let heldNow = (): void => {};
    const taken = new Promise<void>((resolve) => {
      heldNow = resolve;
    });
    const started = await loopbackServer({
      now: () => clock,
      hold: {
        limit: () =>
          new Promise<void>((resolve) => {
            endHold = resolve;
          }),
        held: () => {
          holds += 1;
          heldNow();
        },
      },
    });
    server = started;
    const world = started.world("acme");
    world.host.identity.signIn("ada-credential", "ada");
    const { worker } = await drainingWorker(world, { workerSessions: 1, drainEndsBy: DRAIN_ENDS_BY });

    const answer = fetch(`${started.url}/w/acme/v1/receive`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${worker.mailboxToken}`,
        "content-type": "application/json",
        [DRAIN_HEADER]: DRAIN_READS,
      },
      body: JSON.stringify({ topology: "build", after: 0, wait: 60_000 }),
    });
    await taken;
    clock += HELD_FOR;
    endHold();
    const received = await answer;

    expect(received.status).toBe(200);
    expect([received.headers.get(DRAIN_ENDS_BY_HEADER), received.headers.get(DRAIN_LEFT_HEADER)]).toEqual([
      String(DRAIN_ENDS_BY),
      String(DRAIN_ENDS_BY - START - HELD_FOR),
    ]);
    // The last ask, at the limit, holds nothing, so it is not told as a hold
    // taken: a test waiting on `held` for a second receive would go on early.
    expect(holds).toBe(1);
  });
});
