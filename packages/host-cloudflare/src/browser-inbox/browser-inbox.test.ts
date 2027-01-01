import { deliveryId, instant, messageId, type PersonalInbox, positionId, topologyName } from "@politburo/core";
import { expect, it, vi } from "vitest";
import { serveInbox } from "./browser-inbox.ts";

function checked<T>(answer: { ok: true; value: T } | { ok: false }): T {
  if (!answer.ok) throw new Error("Invalid example");
  return answer.value;
}

const topology = checked(topologyName("original"));
const at = checked(instant(12345));
const entry = {
  workspace: "known",
  topology,
  delivery: checked(deliveryId("copy")),
  message: checked(messageId("message")),
  sender: { kind: "position", position: checked(positionId("lead")), generation: 3 },
  recipient: { kind: "person", person: "viewer", role: "admin" },
  body: "A private copy",
  bodyBytes: 14,
  kind: "direct",
  state: "created",
  createdAt: at,
  cursor: { at, scope: "a".repeat(64), sequence: 12 },
} satisfies PersonalInbox["entries"][number];

const answer = {
  admissionTopology: checked(topologyName("current")),
  entries: [entry],
  unread: 1,
  more: true,
  closedAt: at,
};
const origin = "https://example.invalid";

function fixture() {
  const session = vi.fn(async () => ({ id: crypto.randomUUID(), person: "viewer" }));
  session.mockResolvedValue({ id: crypto.randomUUID(), person: "viewer" });
  const inboxFor = vi.fn<() => Promise<PersonalInbox | undefined>>().mockResolvedValue(answer);
  const chooseMail = vi.fn(async () => true);
  const refused = vi.fn(async () => undefined);
  const offline = vi.fn(async (): Promise<undefined> => {
    throw new Error("Offline");
  });
  const directory = {
    session,
    turns: new Map(),
    candidates: async () => ["known", "private-name", "unchecked-name"],
    workspaces: {
      getByName: (name: string) => ({
        inboxFor: name === "known" ? inboxFor : name === "private-name" ? refused : offline,
        chooseMail,
      }),
    },
  };
  const read = async (search = "") =>
    (await serveInbox(new Request(`${origin}/workspaces${search}`), directory)).text();
  const post = (body: URLSearchParams, path = "/workspaces?in=known&delivery=copy") =>
    serveInbox(new Request(origin + path, { method: "POST", headers: { origin }, body }), directory);
  return { read, post, session, inboxFor, refused, offline, chooseMail };
}

it("drops an unbound name and never discloses unchecked names or their submitted cursors", async () => {
  const { read, inboxFor, session, chooseMail } = fixture();
  const html = await read(`?before=unchecked-name:${"a".repeat(64)}:100:10`);
  expect(html.includes("Closed")).toBe(true);
  expect(html.includes("A private copy")).toBe(true);
  expect(html.includes("private-name") || html.includes("unchecked-name")).toBe(false);
  inboxFor.mockRejectedValue(new Error("Offline"));
  const retry = await read("?retry=1");
  expect(retry).toContain("Unconfirmed · known");
  expect(retry).not.toContain("A private copy");
  expect(retry).toContain("Couldn’t load mail");
  expect(retry).not.toContain("unread in workspaces that answered");
  inboxFor.mockResolvedValueOnce(undefined);
  expect(await read("?retry=1")).not.toContain("known");
  expect(await read("?retry=1")).not.toContain("known");
  inboxFor.mockResolvedValueOnce(answer);
  await read();
  session.mockResolvedValue({ id: crypto.randomUUID(), person: "viewer" });
  expect(await read("?retry=1")).not.toContain("known");
  expect(chooseMail).not.toHaveBeenCalled();
});

it("narrows before reading and checks the session again before showing a selection", async () => {
  const { read, inboxFor, refused, offline, session } = fixture();
  const html = await read("?workspace=known&topology=original&in=known&delivery=missing");
  expect(refused).not.toHaveBeenCalled();
  expect(offline).not.toHaveBeenCalled();
  expect(inboxFor).toHaveBeenCalledWith({ caller: { kind: "person", id: "viewer" }, topology, delivery: "missing" });
  expect(html.includes("This message is unavailable.")).toBe(true);
  const absent = await read("?in=absent&delivery=copy");
  const forbidden = await read("?in=private-name&delivery=copy");
  for (const page of [absent, forbidden]) expect(page.includes("This message is unavailable.")).toBe(true);
  session.mockResolvedValueOnce({ id: crypto.randomUUID(), person: "viewer" });
  expect((await read()).includes("A private copy")).toBe(false);
});

it("binds a choice to the session, delivery and both topologies and reports an uncertain outcome", async () => {
  const { read, post, chooseMail, session } = fixture();
  const html = await read();
  const field = (name: string) => {
    const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
    if (!value) throw new Error("Missing choice");
    return value;
  };
  const command = field("command");
  const body = new URLSearchParams({ command, csrf: field("csrf") });
  expect((await post(body, "/workspaces?in=known&delivery=other")).status).toBe(403);
  const edited = new URLSearchParams(body);
  edited.set("command", command.replace("original", "changed"));
  expect((await post(edited)).status).toBe(403);
  expect(chooseMail).not.toHaveBeenCalled();
  chooseMail.mockRejectedValueOnce(new Error("Lost reply"));
  const lost = await post(body);
  expect(lost.status).toBe(303);
  expect(lost.headers.get("location")).toBe("/workspaces?notice=uncertain");
  expect((await read("?notice=uncertain")).includes("Receipt unconfirmed")).toBe(true);
  expect((await post(body)).headers.get("location")).toBe("/workspaces?in=known&delivery=copy");
  expect(chooseMail.mock.calls[0]).toEqual(chooseMail.mock.calls[1]);
  expect(chooseMail).toHaveBeenCalledWith(
    expect.objectContaining({
      topology: "current",
      expectedTopology: "original",
      delivery: "copy",
      caller: { kind: "person", person: "viewer" },
      route: "choose",
    }),
  );
  session.mockResolvedValue({ id: crypto.randomUUID(), person: "viewer" });
  expect((await post(body)).status).toBe(403);
  expect(chooseMail).toHaveBeenCalledTimes(2);
});
