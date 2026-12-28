import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  issuedStandingInviteAnswer,
  listedPositionsAnswer,
  listedStandingInvitesAnswer,
  reportedInAnswer,
} from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";

// A standing invite through the Worker, against a real workspace object
// (#490): the owner issues, lists and revokes one, and a session reports in
// with it. What the object keeps and what the Worker logs never hold its
// text, which only the issue's answer carries.

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };
const TO_LEAD = { kind: "position", position: "payments/lead", direct: "allowed" } as const;

type Answer = { readonly status: number; readonly body: unknown };

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

const AS_OWNER = { authorization: `Owner ${ownerToken()}` };

function resultOf(answer: Answer): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function post(workspace: string, operation: string, body: unknown, authorization?: string): Promise<Answer> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "politburo-charter": "reads",
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

/** Every value in every table of the workspace's database, the platform's own aside, as text. */
function keptBy(workspace: string): Promise<string> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) =>
    instance.storage.transaction(async (tx) => {
      const tables = await tx.query(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
        [],
      );
      const rows: unknown[] = [];
      for (const { name } of tables) rows.push(await tx.query(`SELECT * FROM "${String(name)}"`, []));
      return JSON.stringify(rows);
    }),
  );
}

/** What the Worker logged while `run` ran, as text. */
async function loggedWhile(run: () => Promise<void>): Promise<string> {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  await run();
  return JSON.stringify(spies.map((spy) => spy.mock.calls));
}

afterEach(() => vi.restoreAllMocks());

describe("a standing invite through the Worker", () => {
  it("is issued, joined by, listed and revoked, and its text is kept nowhere and logged nowhere", async () => {
    const workspace = "standing-alpha";
    let code = "";
    const logged = await loggedWhile(async () => {
      resultOf(
        await post(
          workspace,
          "apply_topology",
          { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
          AS_OWNER.authorization,
        ),
      );
      const invite = issuedStandingInviteAnswer.parse(
        resultOf(
          await post(
            workspace,
            "issue_standing_invite",
            { commandId: "standing", topology: "build", covers: TO_LEAD },
            AS_OWNER.authorization,
          ),
        ),
      );
      code = invite.code;
      const reported = reportedInAnswer.parse(
        resultOf(
          await post(workspace, "report_in", {
            commandId: "report",
            code,
            harness: { variable: "CLAUDE_SESSION_ID", id: "abc-1" },
          }),
        ),
      );
      expect(reported.key).toBe("payments/lead");

      const positions = listedPositionsAnswer.parse(
        resultOf(await post(workspace, "list_positions", { topology: "build", after: 0 }, AS_OWNER.authorization)),
      );
      expect(positions.positions.map((each) => each.joinedBy)).toEqual([invite.id]);
      const invites = listedStandingInvitesAnswer.parse(
        resultOf(
          await post(workspace, "list_standing_invites", { topology: "build", after: 0 }, AS_OWNER.authorization),
        ),
      );
      expect(invites.invites.map((each) => [each.id, each.joins])).toEqual([[invite.id, 1]]);

      resultOf(
        await post(
          workspace,
          "revoke_standing_invite",
          { commandId: "revoke", topology: "build", invite: invite.id },
          AS_OWNER.authorization,
        ),
      );
      const refused = await post(workspace, "report_in", { commandId: "after-revoke", code });
      expect(refused).toEqual({ status: 401, body: { error: { code: "standing_invite_revoked" } } });
      // A forged text, refused before any invite is read, is logged nowhere either.
      const forged = await post(workspace, "report_in", { commandId: "forged", code: `${code.slice(0, -1)}x` });
      expect(forged.status).toBe(401);
    });

    const proof = code.slice(code.indexOf(".") + 1);
    expect(proof).toHaveLength(64);
    expect(logged).not.toContain(proof);
    const kept = await keptBy(workspace);
    // The read reaches the invite's rows: its id is kept, by the log and the owner's list.
    expect(kept).toContain(code.slice("pbsi_".length, code.indexOf(".")));
    expect(kept).not.toContain(proof);
  });
});
