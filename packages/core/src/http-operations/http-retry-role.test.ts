import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type Answer, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  issuedRoleInviteAnswer,
  issuedStandingInviteAnswer,
  OPERATIONS,
  type OperationName,
  receivedAnswer,
  reportedInAnswer,
} from "./http-operations.ts";

// Given a person who held a role when the control plane stored their command,
// when they send the same command again under its id once that role is gone,
// then they are refused as a person who does not hold it, not given the stored
// outcome (issue #408): a stored outcome is replayed by its command id alone,
// so without this a person whose role was taken away could still read what
// their earlier command was given, such as an enrolment code's text.

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
  ({ lead, worker } = await drainingWorker(world));
  await ownerBinding("bind_role", "bea", "bind-bea");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;

async function ownerBinding(route: "bind_role" | "unbind_role", person: string, commandId: string): Promise<void> {
  const answer = await world.post(route, { commandId, topology: "build", person, role: "owner" }, ADA);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

/**
 * How a route treats a person's command sent again under its id: it replays
 * the stored outcome once it has asked again whether the person holds the
 * role (`replays_person_command`), or it stores no outcome a person could
 * replay, so every call is judged afresh (`judges_afresh`), or no person calls
 * it (`not_person`), or only the deployment's owner calls it, whom the host
 * is asked about at every call, the retry included, so one it no longer names
 * is refused before any stored outcome is read (`asks_deployment_owner`,
 * shown in `http-workspace-closing.test.ts`). Written out over every route, so a route added without a
 * class here does not compile, and a route that replays a person's command
 * has a scenario below.
 */
type RetryClass = "replays_person_command" | "judges_afresh" | "not_person" | "asks_deployment_owner";

const RETRY_CLASSES = {
  apply_topology: "replays_person_command",
  export_topology: "judges_afresh",
  plan_topology: "judges_afresh",
  issue_enrolment_code: "replays_person_command",
  issue_role_invite: "replays_person_command",
  issue_standing_invite: "replays_person_command",
  list_standing_invites: "judges_afresh",
  revoke_standing_invite: "replays_person_command",
  report_in: "not_person",
  bind_role: "replays_person_command",
  unbind_role: "replays_person_command",
  reply: "replays_person_command",
  send: "replays_person_command",
  receive: "judges_afresh",
  fetch: "judges_afresh",
  fetch_return: "judges_afresh",
  list_returns: "judges_afresh",
  list_unacked: "not_person",
  fetch_sent: "judges_afresh",
  list_sent: "not_person",
  ack_receipt: "replays_person_command",
  ack_processing: "replays_person_command",
  issue_mailbox_token: "not_person",
  heartbeat: "not_person",
  fetch_charter: "not_person",
  list_positions: "judges_afresh",
  hand_over: "not_person",
  end_drain: "replays_person_command",
  end_session: "replays_person_command",
  close_workspace: "asks_deployment_owner",
  open_workspace: "asks_deployment_owner",
  workspace_positions: "judges_afresh",
} as const satisfies { readonly [Name in OperationName]: RetryClass };

type Replaying = {
  [Name in OperationName]: (typeof RETRY_CLASSES)[Name] extends "replays_person_command" ? Name : never;
}[OperationName];

/**
 * A route's command as bea sends it, once each, with what is set up first,
 * and the refusal bea gets for it once she is no longer an owner.
 */
type Scenario = {
  readonly before?: () => Promise<void>;
  readonly body: () => Promise<object>;
  readonly refused: { readonly status: number; readonly code: string };
};

const SCENARIOS: { readonly [Name in Replaying]: Scenario } = {
  apply_topology: {
    body: async () => ({
      commandId: "apply-3",
      topology: "build",
      baseVersion: 2,
      document: { topology: "build", teams: { payments: { lead: { role: "lead" }, helper: { role: "worker" } } } },
    }),
    refused: { status: 403, code: "topology_not_owner" },
  },
  issue_enrolment_code: {
    body: async () => ({ commandId: "issue-again", topology: "build", position: lead.position }),
    refused: { status: 403, code: "enrolment_code_not_owner" },
  },
  issue_role_invite: {
    body: async () => ({ commandId: "invite", topology: "build", team: "payments", role: "lead" }),
    refused: { status: 403, code: "role_invite_not_owner" },
  },
  issue_standing_invite: {
    body: async () => ({
      commandId: "standing",
      topology: "build",
      covers: { kind: "position", position: "payments/lead", direct: "allowed" },
    }),
    refused: { status: 403, code: "standing_invite_not_owner" },
  },
  revoke_standing_invite: {
    body: async () => {
      const issued = await world.post(
        "issue_standing_invite",
        {
          commandId: "standing",
          topology: "build",
          covers: { kind: "position", position: "payments/lead", direct: "allowed" },
        },
        ADA,
      );
      expect(issued.status, JSON.stringify(issued.body)).toBe(200);
      const answer = resultOf(issued);
      const invite = typeof answer === "object" && answer !== null ? Reflect.get(answer, "id") : undefined;
      return { commandId: "revoke", topology: "build", invite };
    },
    refused: { status: 403, code: "standing_invite_not_owner" },
  },
  bind_role: {
    before: async () => world.host.identity.signIn("cy-credential", "cy"),
    body: async () => ({ commandId: "bind-cy", topology: "build", person: "cy", role: "owner" }),
    refused: { status: 403, code: "role_binding_not_owner" },
  },
  unbind_role: {
    before: async () => ownerBinding("bind_role", "cy", "bind-cy"),
    body: async () => ({ commandId: "unbind-cy", topology: "build", person: "cy", role: "owner" }),
    refused: { status: 403, code: "role_binding_not_owner" },
  },
  reply: {
    body: async () => ({
      commandId: "reply",
      topology: "build",
      source: await deliveryToBea(),
      to: { kind: "session", position: lead.position, generation: 1 },
      kind: "direct",
      body: "Take issue 12.",
    }),
    refused: { status: 404, code: "mailbox_unknown" },
  },
  send: {
    body: async () => ({
      commandId: "send",
      topology: "build",
      to: { kind: "position", position: lead.position },
      kind: "direct",
      body: "Take issue 12.",
    }),
    refused: { status: 403, code: "send_not_authorised" },
  },
  ack_receipt: {
    body: async () => ({ commandId: "receipt", topology: "build", delivery: await deliveryToBea() }),
    refused: { status: 404, code: "mailbox_unknown" },
  },
  ack_processing: {
    body: async () => {
      const delivery = await deliveryToBea();
      const receipt = await world.post("ack_receipt", { commandId: "receipt", topology: "build", delivery }, BEA);
      expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
      return { commandId: "done", topology: "build", delivery };
    },
    refused: { status: 404, code: "mailbox_unknown" },
  },
  end_session: {
    body: async () => {
      const topology = "build";
      const document = {
        topology,
        teams: { payments: { lead: { role: "lead" }, pool: { role: "worker", up_to: 1 } } },
      };
      resultOf(await world.post("apply_topology", { commandId: "pool", topology, baseVersion: 2, document }, ADA));
      const { code } = issuedRoleInviteAnswer.parse(
        resultOf(await world.post("issue_role_invite", { commandId: "invite", topology, group: "payments/pool" }, ADA)),
      );
      const { position } = reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: "join", code })));
      return { commandId: "end", topology, position };
    },
    refused: { status: 403, code: "drain_end_not_owner" },
  },
  end_drain: {
    body: async () => ({ commandId: "end", topology: "build", position: worker.position }),
    refused: { status: 403, code: "drain_end_not_owner" },
  },
};

/** The lead's mail to the topology's owners, as bea's receive gives it: the delivery to bea. */
async function deliveryToBea(): Promise<string> {
  const sent = await world.post(
    "send",
    {
      commandId: "to-owners",
      topology: "build",
      to: { kind: "person_role", role: "owner" },
      kind: "inform",
      body: "Issue 12 is blocked.",
    },
    { authorization: `Bearer ${lead.token}` },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  const received = receivedAnswer.parse(resultOf(await world.post("receive", { topology: "build", after: 0 }, BEA)));
  const [notice] = received.notices;
  if (notice === undefined) throw new Error("bea was handed no delivery");
  return notice.delivery;
}

function codeOf(answer: Answer): { readonly status: number; readonly code: unknown } {
  const { body } = answer;
  const code =
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "object" &&
    body.error !== null
      ? Reflect.get(body.error, "code")
      : undefined;
  return { status: answer.status, code };
}

describe("the class of each route for a person's command sent again", () => {
  it("names a person's route as one, and only those", () => {
    for (const name of Object.keys(OPERATIONS).filter((each): each is OperationName =>
      Object.hasOwn(OPERATIONS, each),
    )) {
      const byPerson = ["person", "deployment_owner", "person_or_session", "receiver"].includes(
        OPERATIONS[name].caller,
      );
      expect(RETRY_CLASSES[name] !== "not_person", name).toBe(byPerson);
    }
  });
});

const REPLAYING: readonly Replaying[] = Object.keys(SCENARIOS).filter((name): name is Replaying =>
  Object.hasOwn(SCENARIOS, name),
);
/**
 * The scenarios a person with no role left here meets, once where the host
 * gives no standing, as a host with no people but its owner does, and once
 * where it says bea may neither make a workspace nor start a topology, as a
 * person token's does (#420 part 3c). A person with no role here is answered
 * as one unknown here but for a command whose outcome is stored under its id,
 * which goes on to be judged as on any other call.
 */
function retries(): void {
  describe.each(REPLAYING)("%s sent again under its command id", (route) => {
    const scenario = SCENARIOS[route];

    it("gives back the first answer while the person still holds the role", async () => {
      await scenario.before?.();
      const body = await scenario.body();
      const first = await world.post(route, body, BEA);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const log = await world.log();

      expect(await world.post(route, body, BEA)).toEqual(first);
      expect(await world.log()).toEqual(log);
    });

    it("is refused once the person no longer holds it, appending nothing", async () => {
      await scenario.before?.();
      const body = await scenario.body();
      const first = await world.post(route, body, BEA);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await ownerBinding("unbind_role", "bea", "unbind-bea");
      const log = await world.log();

      expect(codeOf(await world.post(route, body, BEA))).toEqual({
        status: scenario.refused.status,
        code: scenario.refused.code,
      });
      expect(await world.log()).toEqual(log);
    });
  });

  describe("a person's send sent again once their role is gone", () => {
    // A first call cut off after its commit and before it asked wake left its
    // mark with no alarm called for; the retry's refusal gives nothing of the
    // outcome, and still asks wake again for that mark.
    it("still asks for collection expiry if the unread mark is gone", async () => {
      const body = { ...(await SCENARIOS.send.body()), collectWithin: 900_000 };
      const first = await world.post("send", body, BEA);
      expect(resultOf(first)).toMatchObject({ collectBy: 910_000 });
      await ownerBinding("unbind_role", "bea", "unbind-bea");
      await world.core((_, host) =>
        host.storage.transaction((tx) => tx.exec("DELETE FROM due WHERE kind = 'unasked'", [])),
      );
      const asked = world.host.wake.asked.length;
      expect(codeOf(await world.post("send", body, BEA))).toEqual({ status: 403, code: "send_not_authorised" });
      expect(world.host.wake.asked.slice(asked)).toEqual([910_001]);
    });
    it("asks wake again for the mark its first call made", async () => {
      const body = await SCENARIOS.send.body();
      const first = await world.post("send", body, BEA);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const due = world.host.wake.asked.at(-1);
      expect(due).toBeDefined();
      await ownerBinding("unbind_role", "bea", "unbind-bea");
      const asked = world.host.wake.asked.length;

      expect(codeOf(await world.post("send", body, BEA))).toEqual({ status: 403, code: "send_not_authorised" });
      expect(world.host.wake.asked.slice(asked)).toEqual([due]);
    });
  });

  describe("an owner's unbinding of their own role sent again under its id", () => {
    it("gives back the first answer, though the command it repeats took the role away", async () => {
      const body = { commandId: "unbind-self", topology: "build", person: "bea", role: "owner" };
      const first = await world.post("unbind_role", body, BEA);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const log = await world.log();

      expect(await world.post("unbind_role", body, BEA)).toEqual(first);
      expect(await world.log()).toEqual(log);
    });

    it("is refused once the command it repeats took away the role of someone else", async () => {
      await ownerBinding("bind_role", "cy", "bind-cy");
      const body = { commandId: "unbind-cy", topology: "build", person: "cy", role: "owner" };
      const first = await world.post("unbind_role", body, BEA);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await ownerBinding("unbind_role", "bea", "unbind-bea");

      expect(codeOf(await world.post("unbind_role", body, BEA))).toEqual({
        status: 403,
        code: "role_binding_not_owner",
      });
    });
  });
}

describe("where the host gives no standing", () => {
  retries();
});

describe("where bea may neither make a workspace nor start a topology (#420 part 3c)", () => {
  beforeEach(() => {
    world.host.identity.standing("bea-credential", {
      startsTopology: "no",
      makesWorkspaces: "no",
      raisesLimits: "yes",
    });
  });

  retries();

  it("answers a call bea never made, once her role is gone, as from a workspace she holds no place in", async () => {
    await ownerBinding("unbind_role", "bea", "unbind-bea");
    const body = { commandId: "never-sent", topology: "build", person: "cy", role: "owner" };
    const log = await world.log();

    expect(codeOf(await world.post("bind_role", body, BEA))).toEqual({ status: 404, code: "route_unknown" });
    expect(codeOf(await world.post("bind_role", { not: "a command" }, BEA))).toEqual({
      status: 404,
      code: "route_unknown",
    });
    expect(codeOf(await world.post("bind_role", undefined, { ...BEA, text: "not json" }))).toEqual({
      status: 404,
      code: "route_unknown",
    });
    expect(codeOf(await world.post("list_positions", {}, BEA))).toEqual({ status: 404, code: "route_unknown" });
    expect(await world.log()).toEqual(log);
  });

  it("asks wake for nothing for a send refused as unknown here, nor for it sent again", async () => {
    await ownerBinding("unbind_role", "bea", "unbind-bea");
    const body = await SCENARIOS.send.body();
    const asked = world.host.wake.asked.length;

    expect(codeOf(await world.post("send", body, BEA))).toEqual({ status: 404, code: "route_unknown" });
    expect(codeOf(await world.post("send", body, BEA))).toEqual({ status: 404, code: "route_unknown" });
    expect(world.host.wake.asked.slice(asked)).toEqual([]);
  });
});

describe("a person's send refused, and sent again", () => {
  it("asks wake for nothing when the first send was refused too", async () => {
    await ownerBinding("unbind_role", "bea", "unbind-bea");
    const body = await SCENARIOS.send.body();
    expect(codeOf(await world.post("send", body, BEA))).toEqual({ status: 403, code: "send_not_authorised" });
    const asked = world.host.wake.asked.length;

    expect(codeOf(await world.post("send", body, BEA))).toEqual({ status: 403, code: "send_not_authorised" });
    expect(world.host.wake.asked.slice(asked)).toEqual([]);
  });
});

describe("a command sent again under its id, naming another topology than the first", () => {
  // Bea owns both topologies; she loses build, where the first command was judged, and names other in the retry,
  // which she still owns: asked about other alone, the judgement would pass and give back what build gave her.
  beforeEach(async () => {
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply-other", topology: "other", baseVersion: 0, document: { topology: "other", teams: {} } },
      BEA,
    );
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
  });

  const CROSSED: readonly {
    readonly route: Replaying;
    readonly before?: () => Promise<void>;
    readonly body: () => object;
  }[] = [
    {
      route: "unbind_role",
      before: () => ownerBinding("bind_role", "cy", "bind-cy"),
      body: () => ({ commandId: "unbind-cy", topology: "build", person: "cy", role: "owner" }),
    },
    {
      route: "apply_topology",
      body: () => ({
        commandId: "apply-3",
        topology: "build",
        baseVersion: 2,
        document: { topology: "build", teams: { payments: { lead: { role: "lead" }, helper: { role: "worker" } } } },
      }),
    },
    { route: "bind_role", body: () => ({ commandId: "bind-cy", topology: "build", person: "cy", role: "owner" }) },
    {
      route: "send",
      body: () => ({
        commandId: "send",
        topology: "build",
        to: { kind: "position", position: lead.position },
        kind: "direct",
        body: "Take issue 12.",
      }),
    },
  ];

  it.each(CROSSED)(
    "$route rejects a change of topology, giving nothing of the first outcome",
    async ({ route, before, body }) => {
      await before?.();
      const first = await world.post(route, body(), BEA);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await ownerBinding("unbind_role", "bea", "unbind-bea");
      const log = await world.log();

      const retry = world.post(route, { ...body(), topology: "other" }, BEA);
      if (route === "send") expect(codeOf(await retry)).toEqual({ status: 409, code: "send_request_changed" });
      else await expect(retry).rejects.toThrow(/for another command/);
      expect(await world.log()).toEqual(log);
    },
  );

  // A code's or an invite's handler cannot read the topology it was issued in from the streams the retry names, so
  // its operation reads it after `handle` and refuses her as a new command in build would, whatever the retry names.
  it.each([
    {
      route: "issue_enrolment_code",
      body: () => ({ commandId: "issue-again", topology: "build", position: lead.position }),
      code: "enrolment_code_not_owner",
    },
    {
      route: "issue_role_invite",
      body: () => ({ commandId: "invite", topology: "build", team: "payments", role: "lead" }),
      code: "role_invite_not_owner",
    },
  ] as const)(
    "$route refuses her as a new command in the first topology, giving nothing of the first outcome",
    async ({ route, body, code }) => {
      const first = await world.post(route, body(), BEA);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await ownerBinding("unbind_role", "bea", "unbind-bea");
      const log = await world.log();

      const again = await world.post(route, { ...body(), topology: "other" }, BEA);

      expect([again.status, again.body]).toEqual([403, { error: { code } }]);
      expect(await world.log()).toEqual(log);
    },
  );

  // The drain's end keeps the topology in its command id's scope, so a retry naming another is a new command. A
  // person's mail names no topology, so an ack judges a person by whichever topology the command names, as a new ack
  // naming other would: replaying the first gives her nothing a new one would not.
  it("judges the drain's end afresh, as a new command", async () => {
    const body = { commandId: "end", topology: "build", position: worker.position };
    const first = await world.post("end_drain", body, BEA);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await ownerBinding("unbind_role", "bea", "unbind-bea");

    expect(codeOf(await world.post("end_drain", { ...body, topology: "other" }, BEA))).toEqual({
      status: 404,
      code: "position_unknown",
    });
  });

  it("gives back a refusal stored for a position of another topology, which the retry names again", async () => {
    const body = { commandId: "issue-elsewhere", topology: "other", position: lead.position };
    const first = await world.post("issue_enrolment_code", body, BEA);
    expect(codeOf(first)).toEqual({ status: 404, code: "position_unknown" });
    const log = await world.log();

    expect(await world.post("issue_enrolment_code", body, BEA)).toEqual(first);
    expect(await world.log()).toEqual(log);
  });
});

describe("an enrolment code's issue sent again under its id, naming another position than the first", () => {
  // The CLI's `issue-code --command-id` meets this answer and prints no code for a position it did not ask for.
  it("gives back the first code, for its own position, when that position is of the topology the retry names", async () => {
    const body = { commandId: "issue-again", topology: "build", position: lead.position };
    const first = await world.post("issue_enrolment_code", body, BEA);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const log = await world.log();

    const again = await world.post("issue_enrolment_code", { ...body, position: worker.position }, BEA);

    expect([again.status, again.body]).toEqual([200, first.body]);
    expect(await world.log()).toEqual(log);
  });

  // Bea owns other too, and still owns build, where the first code's position is: a new command there gives her one.
  it("gives back the first code when the retry names another topology the issuer still owns as well", async () => {
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply-other", topology: "other", baseVersion: 0, document: { topology: "other", teams: {} } },
      BEA,
    );
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const body = { commandId: "issue-again", topology: "build", position: lead.position };
    const first = await world.post("issue_enrolment_code", body, BEA);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const log = await world.log();

    const again = await world.post(
      "issue_enrolment_code",
      { ...body, topology: "other", position: "position-elsewhere" },
      BEA,
    );

    expect([again.status, again.body]).toEqual([200, first.body]);
    expect(await world.log()).toEqual(log);
  });

  it("refuses it as a new command there would be, giving nothing of the code, once the issuer no longer owns its topology", async () => {
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply-other", topology: "other", baseVersion: 0, document: { topology: "other", teams: {} } },
      BEA,
    );
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const body = { commandId: "issue-again", topology: "build", position: lead.position };
    const first = await world.post("issue_enrolment_code", body, BEA);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await ownerBinding("unbind_role", "bea", "unbind-bea");
    const log = await world.log();

    const again = await world.post(
      "issue_enrolment_code",
      { ...body, topology: "other", position: "position-elsewhere" },
      BEA,
    );

    expect([again.status, again.body]).toEqual([403, { error: { code: "enrolment_code_not_owner" } }]);
    expect(await world.log()).toEqual(log);
  });
});

describe("a role invite's issue sent again under its id, naming another topology than the first", () => {
  // Bea owns both, so a new command in build would give her an invite; `issue-code` prints none it did not ask for.
  it("gives back the first invite while the issuer still owns its topology, and refuses it once they do not", async () => {
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply-other", topology: "other", baseVersion: 0, document: { topology: "other", teams: {} } },
      BEA,
    );
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const body = { commandId: "invite-again", topology: "build", team: "payments", role: "lead" };
    const first = await world.post("issue_role_invite", body, BEA);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const log = await world.log();

    const again = await world.post("issue_role_invite", { ...body, topology: "other" }, BEA);
    expect([again.status, again.body]).toEqual([200, first.body]);

    await ownerBinding("unbind_role", "bea", "unbind-bea");
    const unbound = await world.log();
    const refused = await world.post("issue_role_invite", { ...body, topology: "other" }, BEA);
    expect([refused.status, refused.body]).toEqual([403, { error: { code: "role_invite_not_owner" } }]);
    expect(unbound.slice(0, log.length)).toEqual(log);
    expect(await world.log()).toEqual(unbound);
  });
});

describe("a standing invite's issue sent again under its id, naming another topology than the first", () => {
  it("refuses it as a new command there would be, giving nothing of the invite, once the issuer no longer owns its topology", async () => {
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply-other", topology: "other", baseVersion: 0, document: { topology: "other", teams: {} } },
      BEA,
    );
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const body = {
      commandId: "standing-again",
      topology: "build",
      covers: { kind: "position", position: "payments/lead", direct: "allowed" },
    };
    const first = await world.post("issue_standing_invite", body, BEA);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await ownerBinding("unbind_role", "bea", "unbind-bea");
    const log = await world.log();

    const again = await world.post("issue_standing_invite", { ...body, topology: "other" }, BEA);

    expect([again.status, again.body]).toEqual([403, { error: { code: "standing_invite_not_owner" } }]);
    expect(await world.log()).toEqual(log);
  });
});

describe("a standing invite's revoke sent again under its id, naming another topology than the first", () => {
  it("refuses it as a new command there would be, giving back no stored success, once the issuer no longer owns its topology", async () => {
    const applied = await world.post(
      "apply_topology",
      { commandId: "apply-other", topology: "other", baseVersion: 0, document: { topology: "other", teams: {} } },
      BEA,
    );
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const issued = await world.post(
      "issue_standing_invite",
      {
        commandId: "standing",
        topology: "build",
        covers: { kind: "position", position: "payments/lead", direct: "allowed" },
      },
      BEA,
    );
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const invite = issuedStandingInviteAnswer.parse(resultOf(issued)).id;
    const body = { commandId: "revoke-again", topology: "build", invite };
    const first = await world.post("revoke_standing_invite", body, BEA);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await ownerBinding("unbind_role", "bea", "unbind-bea");
    const log = await world.log();

    const again = await world.post("revoke_standing_invite", { ...body, topology: "other" }, BEA);

    expect([again.status, again.body]).toEqual([404, { error: { code: "standing_invite_unknown" } }]);
    expect(await world.log()).toEqual(log);
  });
});
