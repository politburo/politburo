import { afterEach, beforeEach, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { appliedTopologyAnswer, sentAnswer } from "./http-operations.ts";

let world: HttpWorld;
const owner = { person: "owner-login" };
const topology = "build";
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn(owner.person, "owner");
  world.host.identity.ownDeployment(owner.person);
});
afterEach(() => world.dispose());

async function team() {
  const document = { topology, teams: { app: { lead: { role: "lead" }, spare: { role: "worker" } } } };
  const result = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        {
          commandId: "apply",
          topology,
          document,
          baseVersion: 0,
        },
        owner,
      ),
    ),
  );
  const lead = result.positions.find((p) => p.key === "app/lead")?.id;
  const spare = result.positions.find((p) => p.key === "app/spare")?.id;
  if (!lead || !spare) throw new Error("Missing example positions");
  return { lead, spare };
}

it("already stores a person's ordinary HTTP send while closed without adding closure to the answer", async () => {
  const { lead } = await team();
  resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
  const response = await world.post(
    "send",
    {
      commandId: "original",
      topology,
      kind: "inform",
      body: "Please check the cover.",
      to: { kind: "position", position: lead },
    },
    owner,
  );
  expect(response.status).toBe(200);
  const answer = sentAnswer.parse(resultOf(response));
  expect(answer.closedAt).toBeUndefined();
  expect(answer.deliveries).toHaveLength(1);
  const stored = await world.core((_, host) =>
    host.storage.transaction((tx) => tx.query("SELECT delivery_id FROM inbox WHERE message_id=?", [answer.message])),
  );
  expect(stored).toEqual([{ delivery_id: answer.deliveries[0] }]);
});
