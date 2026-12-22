import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  listedPositionsAnswer,
  type ReportedInAnswer,
  receivedAnswer,
  reportedInAnswer,
} from "./http-operations.ts";

// Given a workspace that applied this project's topology file as it was
// before the reviewer, the four-position file, at version 1, with a session
// bound to each position and mail outstanding, when the owner applies the
// file with the reviewer through the HTTP boundary, then the reviewer is
// added and can be staffed, and the four sessions, their mail, the role
// bindings and the invites outstanding are as they were.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const FOUR_POSITIONS = {
  topology: "build",
  teams: { politburo: { lead: { role: "lead" }, builders: { role: "worker", count: 3 } } },
};
/** `topology/build.yaml` as it is now, with the reviewer. */
const BUILD = {
  topology: "build",
  teams: {
    politburo: { lead: { role: "lead" }, builders: { role: "worker", count: 3 }, reviewer: { role: "worker" } },
  },
};
const FOUR_KEYS = ["politburo/builders-1", "politburo/builders-2", "politburo/builders-3", "politburo/lead"];
const REPORTED_AT = 10_000;
const REAPPLIED_AT = 20_000;

async function apply(commandId: string, baseVersion: number, document: object): Promise<Answer> {
  return world.post(
    "apply_topology",
    { commandId, topology: "build", baseVersion, document },
    {
      ...ADA,
      now: baseVersion === 0 ? 5_000 : REAPPLIED_AT,
    },
  );
}

async function codeFor(position: string, name: string, now: number): Promise<string> {
  const answer = await world.post(
    "issue_enrolment_code",
    { commandId: `issue-${name}`, topology: "build", position },
    {
      ...ADA,
      now,
    },
  );
  return issuedEnrolmentCodeAnswer.parse(resultOf(answer)).code;
}

function reportIn(code: string, name: string, now: number): Promise<Answer> {
  return world.post("report_in", { commandId: `report-${name}`, code }, { now });
}

const as = (token: string): PostOptions => ({ authorization: `Bearer ${token}`, now: REAPPLIED_AT + 1_000 });

type Staffed = {
  readonly ids: ReadonlyMap<string, string>;
  readonly sessions: ReadonlyMap<string, ReportedInAnswer>;
  readonly codes: ReadonlyMap<string, string>;
  readonly invite: string;
};

/** The four-position file applied, a session bound to each position, the lead's directive to builders-1 outstanding, and a role invite to the builders issued. */
async function staffedAtVersion1(): Promise<Staffed> {
  const applied = appliedTopologyAnswer.parse(resultOf(await apply("apply", 0, FOUR_POSITIONS)));
  const ids = new Map(applied.positions.map((position) => [position.key, position.id]));
  const sessions = new Map<string, ReportedInAnswer>();
  const codes = new Map<string, string>();
  for (const key of FOUR_KEYS) {
    const name = key.replace("/", "-");
    const code = await codeFor(ids.get(key) ?? "", name, REPORTED_AT);
    codes.set(key, code);
    sessions.set(key, reportedInAnswer.parse(resultOf(await reportIn(code, name, REPORTED_AT))));
  }
  const lead = sessions.get("politburo/lead");
  const sent = await world.post(
    "send",
    {
      commandId: "before",
      topology: "build",
      to: { kind: "position", position: ids.get("politburo/builders-1") },
      kind: "direct",
      body: "Sent at version 1.",
    },
    { authorization: `Bearer ${lead?.token}`, now: REPORTED_AT },
  );
  expect(sent.status).toBe(200);
  const invite = issuedRoleInviteAnswer.parse(
    resultOf(
      await world.post(
        "issue_role_invite",
        { commandId: "invite", topology: "build", team: "politburo", role: "worker" },
        { ...ADA, now: REPORTED_AT },
      ),
    ),
  );
  return { ids, sessions, codes, invite: invite.code };
}

function session(staffed: Staffed, key: string): ReportedInAnswer {
  const found = staffed.sessions.get(key);
  if (found === undefined) throw new Error(`No session at ${key}`);
  return found;
}

describe("applying topology/build.yaml over a workspace at the four-position file", () => {
  it("adds the reviewer at version 2, keeping the four positions' ids, and binds no one", async () => {
    const staffed = await staffedAtVersion1();
    const bindingsBefore = (await world.log()).filter((event) => event.stream.kind === "role-bindings");

    const answer = await apply("reapply", 1, BUILD);

    const applied = appliedTopologyAnswer.parse(resultOf(answer));
    expect(applied.version).toBe(2);
    expect(applied.positions.filter((position) => position.key !== "politburo/reviewer")).toEqual(
      [...staffed.ids].map(([key, id]) => ({ key, id })),
    );
    expect(applied.positions.map((position) => position.key)).toContain("politburo/reviewer");
    expect((await world.log()).filter((event) => event.stream.kind === "role-bindings")).toEqual(bindingsBefore);
  });

  it("leaves each bound session's token accepted and its mail outstanding", async () => {
    const staffed = await staffedAtVersion1();
    await apply("reapply", 1, BUILD);

    const builder = session(staffed, "politburo/builders-1");
    const received = receivedAnswer.parse(
      resultOf(await world.post("receive", { topology: "build", after: 0 }, as(builder.token))),
    );

    expect(received.notices).toHaveLength(1);
    for (const key of FOUR_KEYS) {
      const answer = await world.post("receive", { topology: "build", after: 0 }, as(session(staffed, key).token));
      expect(answer.status).toBe(200);
    }
  });

  it("judges a bound session's send under the new version, so the lead may direct the added reviewer", async () => {
    const staffed = await staffedAtVersion1();
    const reviewer = appliedTopologyAnswer
      .parse(resultOf(await apply("reapply", 1, BUILD)))
      .positions.find((position) => position.key === "politburo/reviewer");
    if (reviewer === undefined) throw new Error("No reviewer");

    const sent = await world.post(
      "send",
      {
        commandId: "after",
        topology: "build",
        to: { kind: "position", position: reviewer.id },
        kind: "direct",
        body: "Review the pull request.",
      },
      as(session(staffed, "politburo/lead").token),
    );

    expect(sent.status).toBe(200);
    const stored = (await world.log()).filter((event) => event.type === "MessageStored").at(-1);
    expect(stored?.payload).toMatchObject({ stamp: { topology: "build", topologyVersion: 2 } });
  });

  it("returns the charter a session was first given to a report-in it retries", async () => {
    const staffed = await staffedAtVersion1();
    await apply("reapply", 1, BUILD);

    const retried = reportedInAnswer.parse(
      resultOf(await reportIn(staffed.codes.get("politburo/lead") ?? "", "politburo-lead", REAPPLIED_AT + 1_000)),
    );

    expect(retried.charters).toEqual(session(staffed, "politburo/lead").charters);
    expect(retried.charters.map((charter) => charter.version)).toEqual([1]);
  });

  it("lets the reviewer be staffed by an enrolment code, under a charter of version 2", async () => {
    const staffed = await staffedAtVersion1();
    const reviewer = appliedTopologyAnswer
      .parse(resultOf(await apply("reapply", 1, BUILD)))
      .positions.find((position) => position.key === "politburo/reviewer");
    if (reviewer === undefined) throw new Error("No reviewer");

    const code = await codeFor(reviewer.id, "reviewer", REAPPLIED_AT + 1_000);
    const reported = reportedInAnswer.parse(resultOf(await reportIn(code, "reviewer", REAPPLIED_AT + 1_000)));

    expect([reported.position, reported.key, reported.role]).toEqual([reviewer.id, "politburo/reviewer", "worker"]);
    expect(reported.charters.map((charter) => charter.version)).toEqual([2]);
    expect(reported.generation).toBe(1);
    expect(staffed.sessions.size).toBe(4);
  });

  it("never gives an invite issued before the apply the added position, though it is the one unbound", async () => {
    const staffed = await staffedAtVersion1();
    await apply("reapply", 1, BUILD);

    const answer = await reportIn(staffed.invite, "invited", REAPPLIED_AT + 1_000);

    expect(answer.body).toMatchObject({ error: { code: "role_invite_no_position" } });
  });

  it("lists the added position after the existing ones", async () => {
    await staffedAtVersion1();
    await apply("reapply", 1, BUILD);

    const listed = listedPositionsAnswer.parse(
      resultOf(await world.post("list_positions", { topology: "build", after: 0 }, { ...ADA, now: REAPPLIED_AT })),
    );

    expect(listed.positions.map((position) => position.key)).toEqual([...FOUR_KEYS, "politburo/reviewer"]);
    expect(listed.positions.map((position) => Object.hasOwn(position, "generation"))).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
  });
});
