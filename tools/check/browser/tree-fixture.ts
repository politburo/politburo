import type { Page } from "@playwright/test";
import { webCommand } from "./web-command.ts";

export const origin = "http://127.0.0.1:4174";
const owner = "Owner browser-test-only-synthetic-owner-12345";

type TreeFixture = {
  position: string;
  replace(): Promise<unknown>;
  fill(): Promise<void>;
  remove(): Promise<void>;
  answer(): Promise<unknown>;
};
export async function fixture(workspace: string): Promise<TreeFixture> {
  async function call<T>(operation: string, body: Record<string, unknown>, authorization = owner) {
    const response = await fetch(`${origin}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    });
    if (response.status !== 200) throw new Error(`Example ${operation} refused (${response.status})`);
    const answer: { result: T } = await response.json();
    return answer.result;
  }
  const topology = "build";
  const applied = await call<{ positions: { id: string; key: string }[] }>("apply_topology", {
    commandId: "apply",
    topology,
    baseVersion: 0,
    document: {
      topology,
      teams: {
        app: { lead: { role: "lead" }, teams: { press: { editor: { role: "lead" } } } },
      },
    },
  });
  const position = applied.positions.find((item) => item.key === "app/lead")?.id;
  if (!position) throw new Error("Missing lead");
  async function join(id: string | undefined, label: string) {
    const issued = await call<{ code: string }>("issue_enrolment_code", {
      commandId: `issue-${label}`,
      topology,
      position: id,
    });
    return call<{ token: string }>("report_in", { code: issued.code, commandId: `join-${label}` }, "");
  }
  const original = await join(position, "first");
  async function send(body: string, session = original) {
    await call(
      "send",
      {
        commandId: body.split(" ")[0],
        topology,
        kind: "inform",
        to: { kind: "person_role", role: "owner" },
        body,
        reference: "urn:sample",
      },
      `Bearer ${session.token}`,
    );
  }
  await send("First copy");
  const other = applied.positions.find((item) => item.key === "app/press/editor")?.id;
  await send("Unrelated copy", await join(other, "other"));
  const next = await join(position, "next");
  await send("Replacement copy", next);
  return {
    position,
    replace: () => join(position, "latest"),
    fill: async () => {
      for (let i = 1; i <= 50; i++) await send(`Note-${i} ${i === 50 ? "a".repeat(2048) : "proof"}`, next);
    },
    remove: async () => {
      const request = {
        topology,
        document: { topology, teams: { other: { lead: { role: "lead" } } } },
        terminate: "removed",
      };
      const plan = await call<{ hash: string }>("plan_topology", request);
      await call("apply_topology", { ...request, commandId: "remove", baseVersion: 1, planHash: plan.hash });
    },
    answer: () =>
      call("send", {
        commandId: "answer",
        topology,
        kind: "inform",
        to: { kind: "position", position },
        body: "Answer to lead",
      }),
  };
}

export async function enter(page: Page): Promise<void> {
  const path = await webCommand(origin, owner.slice(6));
  await page.route(`${origin}/open-inbox`, (route) => route.fulfill({ status: 302, headers: { location: path } }));
  await page.goto(`${origin}/open-inbox`).catch(() => {
    throw new Error("Example sign-in failed");
  });
  await page.getByRole("button", { name: "Continue" }).click();
}
