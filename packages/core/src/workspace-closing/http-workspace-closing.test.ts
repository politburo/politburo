import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { personAuthorization } from "../../test-support/fake-identity.ts";
import {
  type Answer,
  DOCUMENT,
  type HttpWorld,
  httpWorld,
  ORIGIN,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  OPERATIONS,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";

// The deployment's owner closes a workspace and opens it again (#455, part
// 2). While it is closed, every call a session makes, and every report-in, is
// refused as workspace_closed, told as a stop (the owners' ruling on #455,
// 27 Dec 2026), storing nothing; a person's call is answered as when open.

let world: HttpWorld;
let position: string;
let session: { readonly token: string; readonly mailboxToken: string };

const ADA = { person: "ada-credential" } as const;
const OWNER = { person: "owner-credential" } as const;
const CLOSED_AT = 20_000;
const OPENED_AT = 30_000;

beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("owner-credential", "olu");
  world.host.identity.ownDeployment("owner-credential");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
        ADA,
      ),
    ),
  );
  const first = applied.positions[0]?.id;
  if (first === undefined) throw new Error("The apply made no position");
  position = first;
  const reported = reportedInAnswer.parse(resultOf(await world.post("report_in", await reportInBody("first"))));
  session = { token: reported.token, mailboxToken: reported.mailboxToken.text };
});
afterEach(() => world.dispose());

async function reportInBody(name: string): Promise<{ readonly commandId: string; readonly code: string }> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: `issue-${name}`, topology: "build", position }, ADA),
    ),
  );
  return { commandId: `report-${name}`, code: issued.code };
}

function close(options: PostOptions = OWNER, commandId = "close"): Promise<Answer> {
  return world.post("close_workspace", { commandId }, { now: CLOSED_AT, ...options });
}

function open(options: PostOptions = OWNER, commandId = "open"): Promise<Answer> {
  return world.post("open_workspace", { commandId }, { now: OPENED_AT, ...options });
}

function answered(answer: Answer): { readonly status: number; readonly body: unknown } {
  return { status: answer.status, body: answer.body };
}

/** Runs `ask` and checks it stored nothing: no event and no outcome. */
async function storingNothing(ask: () => Promise<Answer>): Promise<Answer> {
  const [log, outcomes] = [await world.log(), await world.outcomeIds()];
  const answer = await ask();
  expect(await world.log()).toEqual(log);
  expect(await world.outcomeIds()).toEqual(outcomes);
  return answer;
}

const CLOSED = { status: 403, body: { error: { code: "workspace_closed", stop: true } } };

describe("who may close and open a workspace", () => {
  it("closes it for the deployment's owner, at the call's time", async () => {
    const answer = await close();

    expect(answered(answer)).toEqual({ status: 200, body: { result: { closedAt: CLOSED_AT } } });
    expect((await world.log()).at(-1)).toMatchObject({
      type: "WorkspaceClosed",
      occurredAt: CLOSED_AT,
      payload: { closedBy: { kind: "person", id: "olu" } },
    });
  });

  it("opens it again for the deployment's owner, answering when, with no takeover where none was needed", async () => {
    await close();

    const answer = await open();

    expect(answered(answer)).toEqual({
      status: 200,
      body: { result: { openedAt: OPENED_AT, takeOvers: [] } },
    });
    expect((await world.log()).at(-1)).toMatchObject({
      type: "WorkspaceOpened",
      occurredAt: OPENED_AT,
      payload: { openedBy: { kind: "person", id: "olu" } },
    });
  });

  it.each([
    ["close", close],
    ["open", open],
  ] as const)(
    "refuses to %s for a person the host does not say owns the deployment, storing nothing",
    async (_, call) => {
      const answer = await storingNothing(() => call(ADA));

      expect(answered(answer)).toEqual({ status: 403, body: { error: { code: "caller_not_allowed" } } });
    },
  );

  it.each([
    ["close", close],
    ["open", open],
  ] as const)("refuses to %s for a session's token, storing nothing", async (_, call) => {
    const answer = await storingNothing(() => call({ authorization: `Bearer ${session.token}` }));

    expect(answered(answer)).toEqual({ status: 403, body: { error: { code: "caller_not_allowed" } } });
  });

  it("refuses to close for anyone where the host names no deployment owner", async () => {
    const lone = httpWorld();
    try {
      lone.host.identity.signIn("owner-credential", "olu");

      const answer = await lone.post("close_workspace", { commandId: "close" }, OWNER);

      expect(answered(answer)).toEqual({ status: 403, body: { error: { code: "caller_not_allowed" } } });
    } finally {
      lone.dispose();
    }
  });

  it("refuses to close where the host's identity leaves the owner's check out, as one with no deployment owner does", async () => {
    const answer = await world.core(async (core, host, context) => {
      const served = await core.serveHttp({
        request: new Request(`${ORIGIN}/v1/close_workspace`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: personAuthorization("owner-credential") },
          body: JSON.stringify({ commandId: "close" }),
        }),
        // The fake's own identity with `ownsDeployment` left out.
        host: {
          ...host,
          identity: {
            identify: (request) => host.identity.identify(request),
            canSignIn: (person) => host.identity.canSignIn(person),
          },
        },
        context,
      });
      return { status: served.response.status, body: await served.response.json() };
    }, CLOSED_AT);

    expect(answer).toEqual({ status: 403, body: { error: { code: "caller_not_allowed" } } });
    expect((await world.log()).map((event) => event.type)).not.toContain("WorkspaceClosed");
  });

  it.each([
    ["close", close],
    ["open", open],
  ] as const)(
    "answers a %s from a person who holds no place here route_unknown, as their other calls are",
    async (_, call) => {
      world.host.identity.signIn("bea-credential", "bea");
      world.host.identity.standing("bea-credential", {
        startsTopology: "no",
        makesWorkspaces: "no",
        raisesLimits: "yes",
      });

      const answer = await storingNothing(() => call({ person: "bea-credential" }));

      expect(answered(answer)).toEqual({ status: 404, body: { error: { code: "route_unknown" } } });
    },
  );

  it("refuses a second close as already closed, and an opening of an open workspace as already open", async () => {
    expect(answered(await open(OWNER, "open-first"))).toEqual({
      status: 409,
      body: { error: { code: "workspace_already_open", takeOvers: [] } },
    });
    await close();

    expect(answered(await close(OWNER, "close-again"))).toEqual({
      status: 409,
      body: { error: { code: "workspace_already_closed" } },
    });
  });

  it("gives a close sent again under its id the first answer, appending nothing", async () => {
    const first = await close();

    const again = await storingNothing(() => close(OWNER));

    expect(answered(again)).toEqual(answered(first));
  });

  it("refuses a close sent again once the host no longer says the caller owns the deployment", async () => {
    await close();
    world.host.identity.ownDeployment("ada-credential");

    const again = await storingNothing(() => close(OWNER));

    expect(answered(again)).toEqual({ status: 403, body: { error: { code: "caller_not_allowed" } } });
  });
});

/** Every route but report-in, which reads no token: its code is its credential, below. */
const TOKEN_ROUTES: readonly string[] = Object.keys(OPERATIONS).filter((name) => name !== "report_in");

describe("a closed workspace", () => {
  beforeEach(async () => {
    expect((await close()).status).toBe(200);
  });

  it("walks every route a session calls", () => {
    expect(TOKEN_ROUTES).toEqual(expect.arrayContaining(["send", "receive", "heartbeat", "hand_over", "fetch"]));
  });

  // A session's token on any route meets its caller rule first, which refuses it before the body is read.
  it.each(TOKEN_ROUTES)(
    "refuses %s under a session's token as workspace_closed, storing nothing, and alike again",
    async (name) => {
      const ask = () =>
        world.post(name, { commandId: "walk", topology: "build" }, { authorization: `Bearer ${session.token}` });

      const answer = await storingNothing(ask);
      const again = await storingNothing(ask);

      expect(answered(answer)).toEqual(CLOSED);
      expect(answered(again)).toEqual(CLOSED);
    },
  );

  it("refuses a listener's receive under its mailbox token, storing nothing", async () => {
    const answer = await storingNothing(() =>
      world.post("receive", { topology: "build", after: 0 }, { authorization: `Bearer ${session.mailboxToken}` }),
    );

    expect(answered(answer)).toEqual(CLOSED);
  });

  it("refuses a report-in by enrolment code, storing nothing, and alike when sent again", async () => {
    const body = await reportInBody("closed");

    const answer = await storingNothing(() => world.post("report_in", body));
    const again = await storingNothing(() => world.post("report_in", body));

    expect(answered(answer)).toEqual(CLOSED);
    expect(answered(again)).toEqual(CLOSED);
  });

  it("refuses a report-in by role invite, storing nothing", async () => {
    const invite = issuedRoleInviteAnswer.parse(
      resultOf(
        await world.post(
          "issue_role_invite",
          { commandId: "invite", topology: "build", team: "payments", role: "lead" },
          ADA,
        ),
      ),
    );

    const answer = await storingNothing(() =>
      world.post("report_in", { commandId: "report-invite", code: invite.code }),
    );

    expect(answered(answer)).toEqual(CLOSED);
  });

  it("still tells a report-in with a code that is not one that the code is invalid", async () => {
    const answer = await world.post("report_in", { commandId: "report-bad", code: "walk.not-a-code" });

    expect(answered(answer)).toEqual({ status: 401, body: { error: { code: "enrolment_code_invalid" } } });
  });

  it("answers a person's calls as when open", async () => {
    const issued = await world.post(
      "issue_enrolment_code",
      { commandId: "issue-person", topology: "build", position },
      ADA,
    );
    const listed = await world.post("list_positions", { topology: "build", after: 0 }, ADA);

    expect(issued.status).toBe(200);
    expect(listed.status).toBe(200);
  });

  it("lets a session report in again once opened, with a new code", async () => {
    await open();

    const answer = await world.post("report_in", await reportInBody("opened"), { now: OPENED_AT + 1 });

    expect(answer.status).toBe(200);
  });
});

describe("whether a topology was applied", () => {
  it("is no for a workspace closed before any topology was applied", async () => {
    const fresh = httpWorld();
    try {
      fresh.host.identity.signIn("owner-credential", "olu");
      fresh.host.identity.ownDeployment("owner-credential");
      expect((await fresh.post("close_workspace", { commandId: "close" }, OWNER)).status).toBe(200);

      const applied = await fresh.core((core, host) => core.topologyApplied(host.storage));

      expect(applied).toBe(false);
    } finally {
      fresh.dispose();
    }
  });
});
