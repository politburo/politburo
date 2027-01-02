import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { origin, signIn } from "../browser-sign-in/passkey-test-support.ts";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";

function visit(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(origin + path, { ...init, redirect: "manual" }));
}

it("offers a vacant position only by explicit choice and reads no targets on team history", async () => {
  if (!env.DIRECTORY) throw new Error("Missing directory");
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const person = await directory.addPerson({ name: "Designer", workspaces: 0 });
  const cookie = await signIn(directory, person.id);
  const headers = { cookie };
  const post = async (operation: string, body: object) => {
    const r = await visit(`/w/letters/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Owner ${env.OWNER_TOKEN}` },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(200);
    return (await r.json<{ result: { positions: { id: string }[] } }>()).result;
  };

  const topology = "design";
  const applied = await post("apply_topology", {
    commandId: "apply",
    topology,
    baseVersion: 0,
    document: { topology, teams: { printing: { editor: { role: "worker" } } } },
  });
  const position = applied.positions[0]?.id;
  if (!position) throw new Error("Missing editor");
  await post("bind_role", { commandId: "grant", topology, person: person.id, role: "admin" });
  const object = env.WORKSPACE.getByName("letters");
  const scope = { topology, position };
  const current = await object.treeFor(person.id, scope);
  expect(current?.target).toBeUndefined();
  expect(current?.numbered?.to).toEqual({ kind: "position", position });
  expect(current?.numbered?.actions).toContain("inform");
  const team = await object.treeFor(person.id, { topology });
  expect(team?.target).toBeUndefined();
  expect(team?.numbered).toBeUndefined();
  const path = `/workspaces/tree?workspace=letters&with=me&topology=design&position=${position}`;
  expect((await visit(path, { headers })).status).toBe(200);
});
