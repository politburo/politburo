import { env, exports } from "cloudflare:workers";
import { readTreeQuery } from "@politburo/web";
import { beforeAll, expect, it } from "vitest";
import { compose, recovery, submitSend } from "../browser-inbox/tree-send.ts";
import { origin, signIn } from "../browser-sign-in/passkey-test-support.ts";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";

// Keep cold imports outside the sign-in deadline.
beforeAll(async () => {
  await import("../browser-sign-in/directory-sign-in.ts");
});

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
  const scope = readTreeQuery(new URLSearchParams({ workspace: "letters", with: "me", topology, position }))?.scope;
  if (!scope?.topology) throw new Error("Missing scope");
  const current = await object.treeFor(person.id, scope);
  expect(current?.target).toBeUndefined();
  expect(current?.numbered?.to).toEqual({ kind: "position", position });
  expect(current?.numbered?.actions).toContain("inform");
  const team = await object.treeFor(person.id, { topology: scope.topology });
  expect(team?.target).toBeUndefined();
  expect(team?.numbered).toBeUndefined();
  const path = `/workspaces/tree?workspace=letters&with=me&topology=design&position=${position}`;
  expect((await visit(path, { headers })).status).toBe(200);
  const session = { id: crypto.randomUUID(), person: person.id };
  const address = { workspace: "letters", topology, position, numbered: true };
  const write = await compose(session, address, current?.numbered);
  if (!write) throw new Error("Missing position choice");
  const form = new URLSearchParams({
    command: write.command,
    csrf: write.csrf.reveal(),
    body: "For the next holder",
    reference: "",
    kind: "inform",
    action: "send",
    attempt: "",
  });
  expect(await submitSend(form, session, address, object)).toMatchObject({ state: "sent" });
  form.set("action", "recover");
  form.set("attempt", write.id);
  expect(await submitSend(form, session, address, object)).toMatchObject({ state: "sent" });
  form.set("action", "previous");
  form.set("attempt", "");
  form.set("csrf", (await recovery(session, { ...address, numbered: false })).check.reveal());
  expect(await submitSend(form, session, address, object)).toBeInstanceOf(Response);
  form.set("csrf", (await recovery(session, address)).check.reveal());
  expect(await submitSend(form, session, address, object)).toMatchObject({ state: "sent" });
  await post("unbind_role", { commandId: "remove", topology, person: person.id, role: "admin" });
  const denied = await submitSend(form, session, address, object);
  expect(denied).toMatchObject({ state: "pending", notice: "Check the result before trying again." });
  expect((await visit(path, { headers })).status).toBe(303);
});

it("checks before retrying a lost answer and resends the exact command without a reply source", async () => {
  const session = { id: crypto.randomUUID(), person: "writer" };
  const address = { workspace: "letters", topology: "design", position: "editor", numbered: false };
  const target = {
    topology: address.topology,
    to: { kind: "session", position: "editor", generation: 2 },
    actions: ["inform"],
  } as const;
  const write = await compose(session, address, target);
  if (!write) throw new Error("Expected a form");
  const form = new URLSearchParams({
    command: write.command,
    csrf: write.csrf.reveal(),
    body: "Hello",
    reference: "",
    kind: "inform",
    action: "send",
    attempt: "",
  });
  const calls: unknown[] = [];
  const object = {
    async sendTreeMessage(request: unknown) {
      calls.push(request);
      if (calls.length === 1) throw new Error("Lost response");
      return "sent" as const;
    },
    async sendOutcomeFor() {
      return { kind: "unknown" as const };
    },
  };
  for (const key of ["body", "reference"]) {
    const blocked = new URLSearchParams(form);
    blocked.set(key, `pbsi_sample.${"0".repeat(64)}`);
    const denied = await submitSend(blocked, session, address, object);
    if (!(denied instanceof Response)) throw new Error("Expected refusal");
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe("");
  }
  expect(calls).toHaveLength(0);
  const first = await submitSend(form, session, address, object);
  if (first instanceof Response) throw new Error("Expected a result");
  expect(first.state).toBe("retry");
  expect(calls).toHaveLength(1);
  const retry = await compose(session, address, target, first);
  if (!retry) throw new Error("Missing retry");
  const retired = await compose(session, address, undefined, first);
  expect(retired).toMatchObject({ state: "pending", body: "Hello" });
  form.set("csrf", retry.csrf.reveal());
  form.set("action", "retry");
  form.set("body", "Edited");
  expect(await submitSend(form, session, address, object)).toBeInstanceOf(Response);
  form.set("body", "Hello");
  expect(await submitSend(form, session, { ...address, position: "other" }, object)).toBeInstanceOf(Response);
  expect(await submitSend(form, session, address, object)).toMatchObject({ state: "sent" });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
  expect(calls[0]).toMatchObject({ input: { commandId: write.id, to: target.to, body: "Hello" } });
  expect(calls[0]).not.toHaveProperty("input.source");
});

it("only checks an earlier session, including a recorded refusal", async () => {
  const session = { id: crypto.randomUUID(), person: "writer" };
  const address = { workspace: "letters", topology: "design", position: "editor", numbered: false };
  const { check } = await recovery(session, address);
  const id = `web-${crypto.randomUUID()}`;
  const form = new URLSearchParams({
    command: `2:${id}`,
    csrf: check.reveal(),
    body: "For the original editor",
    reference: "",
    kind: "inform",
    action: "previous",
    attempt: "",
  });
  let reads = 0;
  let sends = 0;
  const object = {
    async sendTreeMessage() {
      sends++;
      return "sent" as const;
    },
    async sendOutcomeFor(request: unknown) {
      reads++;
      expect(request).toMatchObject({
        input: { commandId: id, to: { kind: "session", position: "editor", generation: 2 } },
      });
      return { kind: "refused", error: { code: "message_sender_unknown" } } as const;
    },
  };
  expect(await submitSend(form, session, address, object)).toMatchObject({
    state: "refused",
    body: "For the original editor",
  });
  for (const key of ["position", "topology", "workspace"]) {
    expect(await submitSend(form, session, { ...address, [key]: "other" }, object)).toBeInstanceOf(Response);
  }
  expect(await submitSend(form, { ...session, person: "other" }, address, object)).toBeInstanceOf(Response);
  for (const action of ["send", "retry"]) {
    form.set("action", action);
    expect(await submitSend(form, session, address, object)).toBeInstanceOf(Response);
  }
  expect(reads).toBe(1);
  expect(sends).toBe(0);
});
