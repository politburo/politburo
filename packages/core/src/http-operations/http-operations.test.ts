import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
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
import type { CallerName } from "../http-caller/http-caller.ts";
import * as core from "../index.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  OPERATIONS,
  type OperationName,
  reportedInAnswer,
} from "./http-operations.ts";

// The table of operations against what the core exports, and every route in
// it walked with the requests each must refuse. A route added to the table
// is walked without a new test; an operation added to the entry point fails
// here until it has a route or a reason not to.

type CoreValue = keyof typeof core;

/**
 * The exported operation each route serves, by its name in the entry point.
 * That a route does what its operation does is each route's own tests' to
 * show; this map is what places the export, so it is not also listed below.
 * `issue_mailbox_token` signs with the function `issueMailboxToken` wraps,
 * since its caller rule has already checked the session token. `heartbeat`
 * does nothing but have its caller rule accept the session token, which
 * records the contact with `recordContact`, as every caller rule does for a
 * token that checks.
 */
const ROUTED: Readonly<Record<OperationName, CoreValue>> = {
  apply_topology: "applyTopology",
  issue_enrolment_code: "issueEnrolmentCode",
  issue_role_invite: "issueRoleInvite",
  issue_standing_invite: "issueStandingInvite",
  list_standing_invites: "listStandingInvites",
  revoke_standing_invite: "revokeStandingInvite",
  report_in: "reportIn",
  bind_role: "bindRole",
  unbind_role: "unbindRole",
  reply: "replyMessage",
  send: "sendMessage",
  receive: "receiveMail",
  fetch: "fetchMessage",
  fetch_return: "fetchReturn",
  list_returns: "listReturns",
  list_unacked: "listUnacked",
  fetch_sent: "fetchSent",
  list_sent: "listSent",
  ack_receipt: "ackReceipt",
  ack_processing: "ackProcessing",
  issue_mailbox_token: "issueMailboxToken",
  heartbeat: "recordContact",
  fetch_charter: "fetchCharter",
  list_positions: "listPositions",
  export_topology: "exportTopology",
  plan_topology: "planTopology",
  hand_over: "handOver",
  end_drain: "endDrain",
  end_session: "endSession",
  close_workspace: "closeTheWorkspace",
  open_workspace: "openTheWorkspace",
  workspace_positions: "listWorkspacePositions",
};

/**
 * Every function or handler the entry point exports that is not an operation
 * a client calls, and why. A new export that can be called must be added
 * here or to {@link ROUTED}, so an operation cannot be exported and forgotten.
 */
const NOT_ROUTES: readonly CoreValue[] = [
  // Constructors and checks of one value, which parse at a boundary or inside an operation.
  "addDuration",
  "commandId",
  "deliveryId",
  "duration",
  "enrolmentCodeId",
  "holdsStandingInvite",
  "idConstructor",
  "instant",
  "isHarnessId",
  "isMessageReference",
  "isPersonId",
  "isPersonName",
  "measureBody",
  "messageId",
  "parseGroupKey",
  "parsePlainJson",
  "parsePlainJsonObject",
  "parsePositionKey",
  "parseTeamPath",
  "positionId",
  "providerCode",
  "providerSessionId",
  "sessionLink",
  "topologyName",
  "wakeMethod",
  // The web host calls this for a deliberate receipt. It has no public API route (#633).
  "chooseDelivery",
  // The deployment's own operations, which a host serves apart from a workspace's routes.
  "isDeploymentOperation",
  // The takeover a removal runs in each workspace, and the closing it may run instead, which no
  // caller's route reaches (#462 part 4, #470 part 3).
  "previewWorkspaceRemoval",
  "removeFromWorkspace",
  "standingInviteField",
  "takeOver",
  "takeOversNeeded",
  // `Result` and exhaustiveness helpers.
  "err",
  "ok",
  "unreachable",
  // How a client shows another party's text, which the CLI and the web view share (#630).
  "visibleBody",
  "visibleBodyCounted",
  "visibleJson",
  "visibleLine",
  // Pure decisions an operation makes inside itself: normalising a document,
  // computing a grant set and a charter, and the authority check on a send.
  "authoriseSend",
  "buildCharter",
  "grantSet",
  "normaliseTopology",
  // The kernel a host or the boundary runs operations with: storage, the
  // event store, projections, opening a workspace, and the boundary itself.
  "appendEvents",
  "handle",
  "load",
  "migrate",
  "openEventStore",
  "openProjections",
  "openWorkspace",
  "projectEvents",
  "readLog",
  "readStream",
  "topologyApplied",
  // The host checks a signed-in viewer inside a workspace transaction.
  "holdsARoleHere",
  "rebuildProjector",
  "refuseTransactionControl",
  "serveHttp",
  // Credential checks: the boundary's caller rules run the first two, and report-in the third.
  "authenticateSessionToken",
  "checkEnrolmentCode",
  "checkMailboxToken",
  // Reads an operation makes: receive reads the inbox, report-in the open mail, fetch the body,
  // and listing positions the position list and when each was last heard from.
  "lastHeardFrom",
  "readConversation",
  "readInbox",
  "readMessageBody",
  "readOpenDeliveries",
  // Internal workspace reads for the inbox, selected delivery and reply outcome. No public route.
  "readPersonalDelivery",
  "readPersonalInbox",
  "readReplyOutcome",
  "readSendOutcome",
  "replyFromBrowser",
  "sendFromBrowser",
  "readPositionList",
  // Presence, computed from a last contact when asked: listing positions computes it, as wake will.
  "presenceOf",
  // What the host runs when the time it was asked for falls due: no client calls it.
  "runDue",
  // The control plane's own decision, which removing a person from the deployment makes: no client asks for it.
  "reassignRole",
  // The host reads a tree for a signed-in person without exposing a command.
  "workspaceTree",
  // Pure choice resolution shared with the page, without reading or changing state.
  "resolveNotificationSettings",
];

/**
 * Whether an export can be called as an operation: a function that is not a
 * class (a model or `Secret`), or a handler, which `handle` runs.
 */
function callable(value: unknown): boolean {
  if (typeof value === "function") return !/^class[\s{]/.test(Function.prototype.toString.call(value));
  return typeof value === "object" && value !== null && "decide" in value && typeof value.decide === "function";
}

describe("the table of operations", () => {
  it("has a route for every operation the core exports, and names each in the entry point", () => {
    const exported = Object.entries(core)
      .filter(([, value]) => callable(value))
      .map(([name]) => name)
      .sort();
    const routed = Object.values(ROUTED);

    expect([...routed, ...NOT_ROUTES].sort()).toEqual(exported);
    expect(new Set([...routed, ...NOT_ROUTES]).size).toBe(routed.length + NOT_ROUTES.length);
    expect(Object.keys(ROUTED).sort()).toEqual(Object.keys(OPERATIONS).sort());
  });

  it("tells a function from a class and a handler from a value", () => {
    class Model {}
    expect([() => 1, function named() {}, Model, { decide: () => 1 }, { decide: 1 }, 1, null].map(callable)).toEqual([
      true,
      true,
      false,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("every route in the table", () => {
  let world: HttpWorld;
  /** The credential that each caller rule takes, for a request that should reach its body. */
  let credential: Readonly<Record<CallerName, PostOptions>>;

  beforeEach(async () => {
    world = httpWorld();
    world.host.identity.signIn("ada-credential", "ada");
    world.host.identity.signIn("owner-credential", "olu");
    world.host.identity.ownDeployment("owner-credential");
    const ada = { person: "ada-credential" };
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
          ada,
        ),
      ),
    );
    const position = applied.positions[0]?.id;
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(await world.post("issue_enrolment_code", { commandId: "issue", topology: "build", position }, ada)),
    );
    const { token } = reportedInAnswer.parse(
      resultOf(await world.post("report_in", { commandId: "report", code: issued.code })),
    );
    credential = {
      person: ada,
      deployment_owner: { person: "owner-credential" },
      session: { authorization: `Bearer ${token}` },
      person_or_session: ada,
      receiver: ada,
      session_or_listener: { authorization: `Bearer ${token}` },
      credential_in_body: {},
    };
  });
  afterEach(() => world.dispose());

  const routes = Object.entries(OPERATIONS);
  /** A body with a code that is not one, so report-in, whose code is its credential, has a credential that does not check. */
  const BAD_CODE = { commandId: "walk", code: "walk.not-a-code" };

  function refusal(answer: Answer): { readonly status: number; readonly error: unknown } {
    const body = answer.body;
    if (typeof body !== "object" || body === null || !("error" in body)) {
      throw new Error(`Expected a refusal, got ${answer.status} ${JSON.stringify(body)}`);
    }
    return { status: answer.status, error: body.error };
  }

  /** Runs `ask` and checks it stored nothing: no event and no outcome. */
  async function storingNothing(ask: () => Promise<Answer>): Promise<Answer> {
    const [log, outcomes] = [await world.log(), await world.outcomeIds()];
    const answer = await ask();
    expect(await world.log()).toEqual(log);
    expect(await world.outcomeIds()).toEqual(outcomes);
    return answer;
  }

  it("includes report-in as the one route whose credential is in its body", () => {
    expect(routes.filter(([, route]) => route.caller === "credential_in_body").map(([name]) => name)).toEqual([
      "report_in",
    ]);
  });

  it.each(routes)("refuses %s with no token and no person the host identifies", async (name, route) => {
    const answer = await storingNothing(() => world.post(name, BAD_CODE));

    expect(refusal(answer)).toEqual(
      route.caller === "credential_in_body"
        ? { status: 401, error: { code: "enrolment_code_invalid" } }
        : { status: 401, error: { code: "caller_unidentified" } },
    );
  });

  it.each(routes)("refuses %s with a bearer token that does not check", async (name, route) => {
    const answer = await storingNothing(() => world.post(name, BAD_CODE, { authorization: "Bearer walk.1.not-a-mac" }));

    expect(refusal(answer)).toEqual(
      route.caller === "credential_in_body"
        ? { status: 401, error: { code: "enrolment_code_invalid" } }
        : { status: 401, error: { code: "session_token_invalid" } },
    );
  });

  it("names every field of the workspace and deployment request schemas in invite refusals", () => {
    const invite = `pbsi_a.${"a".repeat(64)}`;
    const fields = new Set<string>();
    for (const [name, schema] of Object.entries(core)) {
      if (!name.endsWith("Request") || !(schema instanceof z.ZodType)) continue;
      const input = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
      for (const field of Object.keys(input.properties ?? {})) fields.add(field);
    }
    expect(fields).toContain("delivery");
    expect(fields).toContain("workspaces");
    for (const field of fields) expect(core.standingInviteField("send", { [field]: invite }), field).toBe(field);
  });

  it.each(routes)("refuses a standing invite in the session link on %s", async (name, route) => {
    const headers = { [core.SESSION_LINK_HEADER]: `https://example.org/pbsi_a.${"a".repeat(64)}` };
    const answer = await storingNothing(() => world.post(name, {}, { ...credential[route.caller], headers }));
    expect(refusal(answer)).toEqual({
      status: 400,
      error: { code: "standing_invite_in_text", field: core.SESSION_LINK_HEADER },
    });
  });

  it.each(routes)("refuses %s with a body that is not its input, saying where", async (name, route) => {
    const answer = await storingNothing(() => world.post(name, [], credential[route.caller]));

    expect(refusal(answer)).toEqual({ status: 400, error: { code: "request_invalid", path: [] } });
  });

  it.each(routes)("refuses %s with a body that is not JSON", async (name, route) => {
    const { authorization, person } = credential[route.caller];
    const headers = new Headers({ "content-type": "application/json" });
    if (authorization !== undefined) headers.set("authorization", authorization);
    if (person !== undefined) headers.set("authorization", personAuthorization(person));
    const answer = await storingNothing(() =>
      world.send(() => new Request(`${ORIGIN}/v1/${name}`, { method: "POST", headers, body: "{" })),
    );

    expect(refusal(answer)).toEqual({ status: 400, error: { code: "request_body_not_json" } });
  });
});
