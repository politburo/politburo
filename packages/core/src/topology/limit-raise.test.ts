import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Answer, type HttpWorld, httpWorld, type PostOptions } from "../../test-support/http/http-world.ts";
import type { PersonStanding } from "../identity/identity.ts";

// Given a workspace whose maker may not raise the limits on sending, when a
// person plans or applies a file that sets one above its default, then the
// file is refused as limit_not_yours_to_raise, naming where, which, the value
// and the default, and nothing is stored, so the same command goes through
// once the standing allows it; while the host cannot tell, a file that raises
// none goes on and one that raises any waits (#470).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;

function raises(raisesLimits: PersonStanding["raisesLimits"], credential = "ada-credential"): void {
  world.host.identity.standing(credential, { startsTopology: "yes", makesWorkspaces: "no", raisesLimits });
}

const TEAM = { lead: { role: "lead" }, worker: { role: "worker" } } as const;
const AT_DEFAULTS = {
  topology: "build",
  limits: { pair_per_hour: 120, pair_per_day: 2_500, sender_per_hour: 300, sender_per_day: 4_000, mail_not_taken: 50 },
  teams: { payments: { ...TEAM, limits: { mail_not_taken: 50 } } },
};
const RAISED_AT_TOP = { ...AT_DEFAULTS, limits: { ...AT_DEFAULTS.limits, sender_per_day: 4_001 } };
const NONE_IN_TEAM = { ...AT_DEFAULTS, teams: { payments: { ...TEAM, limits: { pair_per_day: "none" } } } };

const REFUSED_AT_TOP = {
  status: 403,
  body: {
    error: {
      code: "limit_not_yours_to_raise",
      place: { kind: "topology" },
      limit: "sender_per_day",
      value: 4_001,
      default: 4_000,
    },
  },
};
const WAITS = { status: 503, body: { error: { code: "limit_raise_unknown" } } };

function apply(
  document: object,
  options: { readonly commandId?: string; readonly baseVersion?: number; readonly from?: PostOptions } = {},
): Promise<Answer> {
  return world.post(
    "apply_topology",
    { commandId: options.commandId ?? "apply", topology: "build", baseVersion: options.baseVersion ?? 0, document },
    options.from ?? ADA,
  );
}

function plan(document: object, from: PostOptions = ADA): Promise<Answer> {
  return world.post("plan_topology", { topology: "build", document }, from);
}

function answered(answer: Answer): { readonly status: number; readonly body: unknown } {
  return { status: answer.status, body: answer.body };
}

describe("an apply by a person who may not raise the limits", () => {
  beforeEach(() => raises("no"));

  it("goes through with every limit at its default, at the top level and in a team", async () => {
    expect((await apply(AT_DEFAULTS)).status).toBe(200);
  });

  it("is refused a limit one past its default at the top level, naming where, which, the value and the default", async () => {
    expect(answered(await apply(RAISED_AT_TOP))).toEqual(REFUSED_AT_TOP);
  });

  it("is refused a limit set to none in a team, naming the team", async () => {
    expect(answered(await apply(NONE_IN_TEAM))).toEqual({
      status: 403,
      body: {
        error: {
          code: "limit_not_yours_to_raise",
          place: { kind: "team", team: "payments" },
          limit: "pair_per_day",
          value: "none",
          default: 2_500,
        },
      },
    });
  });

  it("stores nothing, so the same command id goes through once the standing allows it, and then answers as applied", async () => {
    expect(answered(await apply(RAISED_AT_TOP))).toEqual(REFUSED_AT_TOP);
    expect(await world.outcomeIds()).toEqual([]);

    raises("yes");
    const allowed = await apply(RAISED_AT_TOP);
    expect(allowed.status).toBe(200);

    raises("no");
    expect(answered(await apply(RAISED_AT_TOP))).toEqual(answered(allowed));
  });

  it("is refused on a later apply over its own topology, as on the first", async () => {
    expect((await apply(AT_DEFAULTS)).status).toBe(200);

    expect(answered(await apply(RAISED_AT_TOP, { commandId: "again", baseVersion: 1 }))).toEqual(REFUSED_AT_TOP);
  });

  it("gives the decision's refusal first where the base is not current, the file does not read or names another topology", async () => {
    expect((await apply(AT_DEFAULTS)).status).toBe(200);

    const stale = await apply(RAISED_AT_TOP, { commandId: "stale", baseVersion: 0 });
    expect(stale.body).toMatchObject({ error: { code: "topology_version_conflict" } });
    const invalid = await apply({ ...RAISED_AT_TOP, unheard: true }, { commandId: "invalid", baseVersion: 1 });
    expect(invalid.body).toMatchObject({ error: { code: "topology_invalid" } });
    const other = await apply({ ...RAISED_AT_TOP, topology: "other" }, { commandId: "other", baseVersion: 1 });
    expect(other.body).toMatchObject({ error: { code: "topology_name_mismatch" } });
  });

  it("gives a person who is not an owner the decision's refusal, which says nothing of the limits", async () => {
    expect((await apply(AT_DEFAULTS)).status).toBe(200);
    raises("no", "bea-credential");

    const refused = await apply(RAISED_AT_TOP, { commandId: "bea", baseVersion: 1, from: BEA });
    expect(refused.body).toMatchObject({ error: { code: "topology_not_owner" } });
  });
});

describe("an apply the host cannot judge now", () => {
  beforeEach(() => raises("unknown"));

  it("goes on with every limit at its default", async () => {
    expect((await apply(AT_DEFAULTS)).status).toBe(200);
  });

  it("waits with a limit raised, storing nothing, and goes through under the same command once the host can tell", async () => {
    expect(answered(await apply(NONE_IN_TEAM))).toEqual(WAITS);
    expect(await world.outcomeIds()).toEqual([]);

    raises("yes");
    expect((await apply(NONE_IN_TEAM)).status).toBe(200);
  });
});

describe("an apply with no bound", () => {
  it("lets a person who may raise the limits, or one the host gives no standing, raise them", async () => {
    raises("yes");
    expect((await apply(RAISED_AT_TOP)).status).toBe(200);
    const own = { ...NONE_IN_TEAM, topology: "bea-build" };
    const bea = await world.post(
      "apply_topology",
      { commandId: "bea", topology: "bea-build", baseVersion: 0, document: own },
      BEA,
    );
    expect(bea.status).toBe(200);
  });
});

describe("a plan", () => {
  beforeEach(async () => {
    raises("yes");
    expect((await apply(AT_DEFAULTS)).status).toBe(200);
  });

  it("refuses a person who may not raise the limits as the apply does, and plans a file at its defaults", async () => {
    raises("no");
    expect(answered(await plan(RAISED_AT_TOP))).toEqual(REFUSED_AT_TOP);
    expect((await plan(AT_DEFAULTS)).status).toBe(200);
  });

  it("waits while the host cannot tell, only where a limit is raised", async () => {
    raises("unknown");
    expect(answered(await plan(NONE_IN_TEAM))).toEqual(WAITS);
    expect((await plan(AT_DEFAULTS)).status).toBe(200);
  });

  it("gives its own refusals first: a person not an owner, then a file that does not read or names another topology", async () => {
    raises("no");
    raises("no", "bea-credential");
    expect((await plan(RAISED_AT_TOP, BEA)).body).toMatchObject({ error: { code: "topology_plan_not_owner" } });
    expect((await plan({ ...RAISED_AT_TOP, unheard: true })).body).toMatchObject({
      error: { code: "topology_invalid" },
    });
    expect((await plan({ ...RAISED_AT_TOP, topology: "other" })).body).toMatchObject({
      error: { code: "topology_name_mismatch" },
    });
  });

  it("plans a raise for a person who may raise the limits", async () => {
    expect((await plan(NONE_IN_TEAM)).status).toBe(200);
  });
});
