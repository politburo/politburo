import { afterEach, beforeEach, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { Storage } from "../storage/storage.ts";
import {
  appliedTopologyAnswer,
  type BrowserSendRequest,
  browserSendRequest,
  issuedEnrolmentCodeAnswer,
  sentAnswer,
} from "./http-operations.ts";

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

const viewer = { kind: "person", id: "viewer" } as const;
const role = { person: viewer.id, role: "admin", topology };
const by = { kind: "person", id: "owner" } as const;
async function prepare() {
  const { lead, spare } = await team();
  resultOf(await world.post("bind_role", { ...role, commandId: "bind" }, owner));
  const input = browserSendRequest.parse({
    commandId: "note",
    topology,
    kind: "inform",
    body: "Check the cover",
    to: { kind: "position", position: lead },
  });
  return { input, spare };
}
const submit = (input: BrowserSendRequest) =>
  world.core((core, host, context) => core.sendFromBrowser(host, { caller: viewer, input, context }));
const check = (input: BrowserSendRequest, id: string = viewer.id) =>
  world.core((core, host) => core.readSendOutcome(host, { caller: { kind: "person", id }, input }));

it("shares the ordinary send id, binds every field, and reveals nothing to another person", async () => {
  const { input, spare } = await prepare();
  expect(await check(input)).toEqual({ kind: "unknown" });
  const answer = made(await submit(input));
  expect(made(await submit(input))).toEqual(answer);
  world.host.identity.signIn("viewer-login", viewer.id);
  expect(resultOf(await world.post("send", input, { person: "viewer-login" }))).toEqual(answer);
  const notices = world.host.notify.sent.length;
  expect(await check(input)).toEqual({ kind: "sent", ...answer });
  expect(await check(input, by.id)).toEqual({ kind: "unknown" });
  for (const edit of [
    { kind: "direct" },
    { body: "Changed" },
    { reference: "urn:cover" },
    { to: { kind: "position", position: spare } },
    { to: { kind: "session", position: input.to.position, generation: 2 } },
  ]) {
    const changed = browserSendRequest.parse({ ...input, ...edit });
    expect(await submit(changed)).toEqual({ ok: false, error: { code: "send_request_changed" } });
    expect(await check(changed)).toEqual({ kind: "changed" });
  }
  expect(world.host.notify.sent).toHaveLength(notices);
  expect((await world.log()).filter((e) => e.type === "MessageStored")).toHaveLength(1);
  expect((await world.log()).filter((e) => e.type === "DeliveryCreated")).toHaveLength(1);
});

it("rejects a broad target, a deadline or a source and records an exact session refusal", async () => {
  const { input } = await prepare();
  for (const edit of [{ to: { kind: "team", team: "app" } }, { collectWithin: 1 }, { source: "delivery" }])
    expect(browserSendRequest.safeParse({ ...input, ...edit }).success).toBe(false);
  const exact = browserSendRequest.parse({ ...input, to: { ...input.to, kind: "session", generation: 2 } });
  const result = await submit(exact);
  if (result.ok) throw new Error("Sent to a missing generation");
  expect(await check(exact)).toEqual({ kind: "refused", error: result.error });
  expect(await check(input)).toEqual({ kind: "changed" });
});

it("rejects a structurally compatible request carrying a reply source before storing anything", async () => {
  const { input } = await prepare();
  const extra = { ...input, source: "unrelated" };
  await expect(submit(extra)).rejects.toThrow();
  await expect(check(extra)).rejects.toThrow();
  expect(await check(input)).toEqual({ kind: "unknown" });
  expect((await world.log()).some((e) => e.type === "MessageStored")).toBe(false);
});

it("keeps a closed send private after losing the role and wakes only at reopening", async () => {
  const { input } = await prepare();
  resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
  const asks = world.host.wake.asked.length;
  const notices = world.host.notify.sent.length;
  const answer = made(await submit(input));
  expect(answer.closedAt).toBe(10000);
  expect(await check(input)).toEqual({ kind: "sent", ...answer });
  expect(made(await submit(input))).toEqual(answer);
  resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
  expect(await check(input)).toBeUndefined();
  expect((await submit(input)).ok).toBe(false);
  expect(world.host.notify.sent).toHaveLength(notices);
  expect(world.host.wake.asked).toHaveLength(asks);
  resultOf(await world.post("open_workspace", { commandId: "reopen" }, owner));
  expect(world.host.wake.asked).toHaveLength(asks + 1);
});

it.each([false, true])(
  "handles a close after commit and checks the current role before revealing it (removed %s)",
  async (remove) => {
    const { input } = await prepare();
    const asks = world.host.wake.asked.length;
    const notices = world.host.notify.sent.length;
    await world.core(async (core, host, context) => {
      let committed = false;
      const storage: Storage = {
        async transaction(work) {
          const result = await host.storage.transaction(work);
          if (!committed) {
            committed = true;
            if (remove)
              made(
                await core.handle(host.storage, {
                  handler: core.unbindRole,
                  context,
                  command: {
                    commandId: command("remove"),
                    topology: input.topology,
                    role: "admin",
                    person: viewer.id,
                    unboundBy: by,
                    counting: [by.id],
                  },
                }),
              );
            made(
              await core.closeTheWorkspace(host, { context, command: { commandId: command("close"), closedBy: by } }),
            );
          }
          return result;
        },
      };
      const answer = made(await core.sendFromBrowser({ ...host, storage }, { caller: viewer, input, context }));
      expect(answer.closedAt).toBe(remove ? undefined : 10000);
    });
    expect(world.host.notify.sent).toHaveLength(notices);
    expect(world.host.wake.asked).toHaveLength(asks);
    resultOf(await world.post("open_workspace", { commandId: "reopen" }, owner));
    expect(world.host.wake.asked).toHaveLength(asks + 1);
    if (remove) expect(await check(input)).toBeUndefined();
    else expect(await check(input)).toMatchObject({ kind: "sent" });
    expect((await world.log()).filter((e) => e.type === "MessageStored")).toHaveLength(1);
  },
);

it("never substitutes a successor for a reviewed generation, even after a lost answer", async () => {
  const { input } = await prepare();
  async function join(id: string) {
    const { code } = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: `issue-${id}`, topology, position: input.to.position },
          owner,
        ),
      ),
    );
    resultOf(await world.post("report_in", { commandId: `join-${id}`, code }));
  }
  await join("original");
  const exact = browserSendRequest.parse({
    ...input,
    to: { kind: "session", position: input.to.position, generation: 1 },
  });
  const first = made(await submit(exact));
  await join("replacement");
  expect(await check(exact)).toEqual({ kind: "sent", ...first });
  expect(made(await submit(exact))).toEqual(first);
  const changed = browserSendRequest.parse({ ...exact, to: { ...exact.to, generation: 2 } });
  expect(await submit(changed)).toMatchObject({ ok: false, error: { code: "send_request_changed" } });
  expect(await submit({ ...exact, commandId: command("fresh") })).toMatchObject({
    ok: false,
    error: { code: "message_recipient_session_not_current" },
  });
  expect((await world.log()).filter((e) => e.type === "MessageStored")).toHaveLength(1);
});
