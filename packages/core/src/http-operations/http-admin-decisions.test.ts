import fc from "fast-check";
import { expect, it } from "vitest";
import { drainingWorker } from "../../test-support/http/draining-session.ts";
import { DOCUMENT, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  issuedStandingInviteAnswer,
  reportedInAnswer,
} from "./http-operations.ts";

const ADA = { person: "ada-credential" };
const BEA = { person: "bea-credential" };
const topology = "build";
const covers = { kind: "position", position: "payments/lead", direct: "allowed" };

function people() {
  const world = httpWorld();
  world.host.identity.signIn(ADA.person, "ada");
  world.host.identity.signIn(BEA.person, "bea");
  return world;
}

async function admin(world: HttpWorld, action: "bind" | "unbind") {
  resultOf(
    await world.post(`${action}_role`, { topology, commandId: `${action}-admin`, person: "bea", role: "admin" }, ADA),
  );
}

it("allows an admin to issue a group invite and checks the same authority again on retry", async () => {
  const world = people();
  try {
    const document = { topology, teams: { payments: { builders: { role: "worker", up_to: 1 } } } };
    resultOf(await world.post("apply_topology", { commandId: "initial", topology, baseVersion: 0, document }, ADA));
    await admin(world, "bind");
    const issue = () =>
      world.post("issue_role_invite", { commandId: "invite", topology, group: "payments/builders" }, BEA);
    expect(issuedRoleInviteAnswer.parse(resultOf(await issue()))).toMatchObject({
      group: "payments/builders",
      uses: 1,
    });
    await admin(world, "unbind");
    expect(await issue()).toMatchObject({ status: 403, body: { error: { code: "role_invite_not_owner" } } });
  } finally {
    world.dispose();
  }
});

it.each(["owner", "admin"])("lets only a current %s or another manager end an active group session", async (role) => {
  const world = people();
  try {
    const document = {
      topology,
      teams: { payments: { lead: { role: "lead" }, builders: { role: "worker", up_to: 1 } } },
    };
    resultOf(await world.post("apply_topology", { commandId: "initial", topology, baseVersion: 0, document }, ADA));
    const { code } = issuedRoleInviteAnswer.parse(
      resultOf(
        await world.post("issue_role_invite", { commandId: "invite", topology, group: "payments/builders" }, ADA),
      ),
    );
    const { position, token } = reportedInAnswer.parse(
      resultOf(await world.post("report_in", { commandId: "join", code })),
    );
    const request = { commandId: "end", topology, position };
    for (const target of [position, "missing"]) {
      expect(await world.post("end_session", { ...request, position: target, commandId: "before" }, BEA)).toMatchObject(
        { status: 403, body: { error: { code: "drain_end_not_owner" } } },
      );
    }
    const bind = role === "owner" ? owner : admin;
    await bind(world, "bind");
    expect(await world.post("end_session", { ...request, position: "id-1" }, BEA)).toMatchObject({
      status: 409,
      body: { error: { code: "position_not_in_group" } },
    });
    expect(await world.post("end_drain", request, BEA)).toMatchObject({
      status: 409,
      body: { error: { code: "position_not_draining" } },
    });
    const other = "other";
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "second",
          topology: other,
          baseVersion: 0,
          document: { ...document, topology: other },
        },
        BEA,
      ),
    );
    expect(await world.post("end_session", { ...request, topology: other }, BEA)).toMatchObject({
      body: { error: { code: "position_unknown" } },
    });
    const end = () => world.post("end_session", request, BEA);
    expect(resultOf(await end())).toEqual({ position, retiredIn: 1 });
    const before = await world.log();
    expect(resultOf(await end())).toEqual({ position, retiredIn: 1 });
    expect(await world.log()).toEqual(before);
    expect(await world.post("heartbeat", {}, { authorization: `Bearer ${token}` })).toMatchObject({
      status: 409,
      body: { error: { code: "session_position_retired" } },
    });
    await bind(world, "unbind");
    expect(await end()).toMatchObject({ status: 403, body: { error: { code: "drain_end_not_owner" } } });
  } finally {
    world.dispose();
  }
});

async function owner(world: HttpWorld, action: "bind" | "unbind") {
  resultOf(
    await world.post(`${action}_role`, { topology, commandId: `${action}-owner`, person: "bea", role: "owner" }, ADA),
  );
}

// The management rows of the design table, written independently of the
// decisions. Bindings are the only two of these an owner alone may change.
const ADMIN = [
  "export_topology",
  "plan_topology",
  "list_positions",
  "list_standing_invites",
  "issue_enrolment_code",
  "issue_role_invite",
  "revoke_standing_invite",
  "issue_standing_invite",
  "end_drain",
  "apply_topology",
];
const OWNER = [...ADMIN, "bind_role", "unbind_role"];

async function decisions(role: "owner" | "admin" | "neither" | "both", helper: string) {
  const world = people();
  try {
    const { lead, worker } = await drainingWorker(world);
    if (role === "admin" || role === "both") await admin(world, "bind");
    const owns = role === "owner" || role === "both";
    if (owns) await owner(world, "bind");
    const before = (await world.log()).filter((event) => event.stream.kind === "role-bindings");
    const document = { topology, teams: { payments: { lead: { role: "lead" }, [helper]: { role: "worker" } } } };
    const issued = issuedStandingInviteAnswer.parse(
      resultOf(await world.post("issue_standing_invite", { topology, commandId: "by-ada", covers }, ADA)),
    );
    const allowed: string[] = [];
    const tries = [
      ["export_topology", {}],
      ["plan_topology", { document }],
      ["list_positions", { after: 0 }],
      ["list_standing_invites", { after: 0 }],
      ["issue_enrolment_code", { commandId: "code", position: lead.position }],
      ["issue_role_invite", { commandId: "role", team: "payments", role: "lead" }],
      ["revoke_standing_invite", { commandId: "revoke", invite: issued.id }],
      ["issue_standing_invite", { commandId: "standing", covers }],
      ["end_drain", { commandId: "end", position: worker.position }],
      ["apply_topology", { commandId: "apply-3", baseVersion: 2, document }],
      ["bind_role", { commandId: "bind-cy", person: owns ? "cy" : "bea", role: "owner" }],
      ["unbind_role", { commandId: "unbind-ada", person: "ada", role: "owner" }],
    ] as const;
    for (const [route, fields] of tries) {
      const call = () => world.post(route, { topology, ...fields }, BEA);
      const first = await call();
      expect([200, 403], route).toContain(first.status);
      if (first.status === 200) {
        allowed.push(route);
        if ("commandId" in fields) expect((await call()).status, route).toBe(200);
      }
    }
    if (!owns) expect((await world.log()).filter((event) => event.stream.kind === "role-bindings")).toEqual(before);
    expect(allowed).toEqual(owns ? OWNER : role === "admin" ? ADMIN : []);
    if (role === "admin") {
      await admin(world, "unbind");
      for (const [route, fields] of tries) {
        if ("commandId" in fields && ADMIN.includes(route)) {
          expect((await world.post(route, { topology, ...fields }, BEA)).status, route).toBe(403);
        }
      }
    }
  } finally {
    world.dispose();
  }
}

it("matches the design's decisions for each role on fresh calls and retries", { timeout: 120_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("owner" as const, "admin" as const, "neither" as const, "both" as const),
      fc.integer({ min: 1, max: 1000 }).map((n) => `helper-${n}`),
      decisions,
    ),
    {
      examples: [
        ["admin", "helper"],
        ["owner", "helper"],
        ["neither", "helper"],
        ["both", "helper"],
      ],
      numRuns: 8,
    },
  );
});

async function applied() {
  const world = people();
  resultOf(
    await world.post("apply_topology", { topology, commandId: "apply", baseVersion: 0, document: DOCUMENT }, ADA),
  );
  await admin(world, "bind");
  return world;
}

it("refuses a file declaring people and leaves the owner's and admin's bindings alone", async () => {
  const world = await applied();
  try {
    const document = { ...DOCUMENT, people: { bea: { role: "owner" } } };
    const before = await world.log();
    const answer = await world.post(
      "apply_topology",
      { topology, commandId: "declare", baseVersion: 1, document },
      BEA,
    );
    expect(answer.body).toMatchObject({ error: { code: "topology_invalid" } });
    expect(await world.log()).toEqual(before);
  } finally {
    world.dispose();
  }
});

it.each(["admin", "owner", "neither", "removed"])(
  "checks a standing invite when its admin issuer is now %s",
  async (now) => {
    const world = await applied();
    try {
      const { code } = issuedStandingInviteAnswer.parse(
        resultOf(await world.post("issue_standing_invite", { topology, commandId: "standing", covers }, BEA)),
      );
      if (now === "owner" || now === "neither") await admin(world, "unbind");
      if (now === "owner") await owner(world, "bind");
      if (now === "removed") world.host.identity.signsIn("bea", "removed");
      const answer = await world.post("report_in", { commandId: "report", code });
      if (now === "admin" || now === "owner") expect(answer.status).toBe(200);
      else expect(answer.body).toMatchObject({ error: { code: "standing_invite_issuer_gone" } });
    } finally {
      world.dispose();
    }
  },
);

it.each(["code", "role"])("still redeems a short-lived %s after the issuer loses admin", async (kind) => {
  const world = await applied();
  try {
    const request = { topology, commandId: "issue" };
    const { code } =
      kind === "code"
        ? issuedEnrolmentCodeAnswer.parse(
            resultOf(await world.post("issue_enrolment_code", { ...request, position: "id-1" }, BEA)),
          )
        : issuedRoleInviteAnswer.parse(
            resultOf(await world.post("issue_role_invite", { ...request, team: "payments", role: "lead" }, BEA)),
          );
    await admin(world, "unbind");
    expect((await world.post("report_in", { commandId: "report", code })).status).toBe(200);
  } finally {
    world.dispose();
  }
});

it("keeps workspace limits and permission to start a topology separate from admin", async () => {
  const world = await applied();
  try {
    const standing = { startsTopology: "no", makesWorkspaces: "no" } as const;
    world.host.identity.standing(BEA.person, { ...standing, raisesLimits: "no" });
    const document = { ...DOCUMENT, limits: { sender_per_day: 4001 } };
    const raise = () => world.post("apply_topology", { topology, commandId: "raise", baseVersion: 1, document }, BEA);
    expect((await raise()).body).toMatchObject({ error: { code: "limit_not_yours_to_raise" } });
    world.host.identity.standing(BEA.person, { ...standing, raisesLimits: "yes" });
    expect((await raise()).status).toBe(200);
    const other = { ...DOCUMENT, topology: "other" };
    const start = () =>
      world.post("apply_topology", { topology: "other", commandId: "start", baseVersion: 0, document: other }, BEA);
    expect((await start()).status).toBe(403);
    world.host.identity.standing(BEA.person, { ...standing, startsTopology: "yes", raisesLimits: "yes" });
    expect(
      (
        await world.post(
          "apply_topology",
          { topology: "other", commandId: "new", baseVersion: 0, document: other },
          BEA,
        )
      ).status,
    ).toBe(200);
    expect((await world.log()).filter((e) => e.type === "RoleBound")).toMatchObject([
      { stream: { id: "build" }, payload: { person: "ada", role: "owner" } },
      { stream: { id: "build" }, payload: { person: "bea", role: "admin" } },
      { stream: { id: "other" }, payload: { person: "bea", role: "owner" } },
    ]);
  } finally {
    world.dispose();
  }
});

it("exports only the current applied document to managers and never a joined session", async () => {
  const world = people();
  try {
    const team = { builders: { role: "worker", up_to: 2 } };
    const document = { topology, teams: { payments: team } };
    resultOf(await world.post("apply_topology", { topology, commandId: "first", baseVersion: 0, document }, ADA));
    const { code } = issuedRoleInviteAnswer.parse(
      resultOf(
        await world.post("issue_role_invite", { topology, commandId: "issue", group: "payments/builders" }, ADA),
      ),
    );
    const { token, position } = reportedInAnswer.parse(
      resultOf(await world.post("report_in", { commandId: "join", code })),
    );
    const next = { ...document, limits: { pair_per_hour: 4 } };
    resultOf(
      await world.post("apply_topology", { topology, commandId: "second", baseVersion: 1, document: next }, ADA),
    );
    await admin(world, "bind");
    const before = await world.log();
    const read = (who: { person: string } | { authorization: string }, name = topology) =>
      world.post("export_topology", { topology: name }, who);
    const answer = resultOf(await read(ADA));
    expect(answer).toMatchObject({
      version: 2,
      document: { limits: next.limits, positions: [], groups: [{ key: "payments/builders", up_to: 2 }] },
    });
    expect(JSON.stringify(answer)).not.toContain(position);
    expect(resultOf(await read(BEA))).toEqual(answer);
    expect(await world.log()).toEqual(before);
    await admin(world, "unbind");
    const denied = await read(BEA, "absent");
    expect(denied).toMatchObject({ status: 403, body: { error: { code: "caller_not_allowed" } } });
    for (const caller of [BEA, { authorization: `Bearer ${token}` }]) {
      const refused = await read(caller);
      expect([refused.status, refused.body]).toEqual([denied.status, denied.body]);
    }
  } finally {
    world.dispose();
  }
});
