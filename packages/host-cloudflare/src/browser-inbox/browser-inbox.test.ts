import { deliveryId, instant, messageId, type PersonalInbox, positionId, topologyName } from "@politburo/core";
import { expect, it, vi } from "vitest";
import { serveInbox } from "./browser-inbox.ts";
import { InboxReports } from "./reports.ts";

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

function fixture(names = ["known", "private-name", "unchecked-name"]) {
  const session = vi.fn<() => Promise<{ id: string; person: string } | undefined>>();
  session.mockResolvedValue({ id: crypto.randomUUID(), person: "viewer" });
  const inboxFor = vi.fn<() => Promise<PersonalInbox | undefined>>().mockResolvedValue(answer);
  const finishMail = vi.fn(async () => true);
  const chooseMail = vi.fn(async () => true);
  const refused = vi.fn(async () => undefined);
  const offline = vi.fn(async (): Promise<undefined> => {
    throw new Error("Offline");
  });
  const directory = {
    session,
    turns: new Map(),
    reports: new InboxReports(),
    candidates: async () => names,
    workspaces: {
      getByName: (name: string) => ({
        inboxFor: name === "known" ? inboxFor : name === "private-name" ? refused : offline,
        chooseMail,
        finishMail,
      }),
    },
  };
  const read = async (search = "") =>
    (await serveInbox(new Request(`${origin}/workspaces${search}`), directory)).text();
  const post = (body: URLSearchParams | string, path = "/workspaces?in=known&delivery=copy") =>
    serveInbox(
      new Request(origin + path, {
        method: "POST",
        headers: { origin, "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
      directory,
    );
  return {
    read,
    post,
    turns: directory.turns,
    session,
    inboxFor,
    refused,
    offline,
    chooseMail,
    finishMail,
    reports: directory.reports,
  };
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
  expect(retry).not.toContain(" unread · ");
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

for (const method of ["GET", "POST"]) {
  it(`shows the plain signed-out page when the session expires during ${method}`, async () => {
    const { session, read, post, chooseMail } = fixture();
    const viewer = { id: crypto.randomUUID(), person: "viewer" };
    session.mockResolvedValue(viewer);
    const form = choice(await read());
    session.mockResolvedValueOnce(viewer).mockResolvedValueOnce(undefined);
    const page = method === "GET" ? await read() : await (await post(form)).text();
    expect(page).toContain("One team of coding agents");
    expect(page).not.toContain("Open a new link");
    expect(page).not.toContain("A private copy");
    expect(chooseMail).not.toHaveBeenCalled();
  });
}

it("binds a choice to the session, delivery and both topologies and reports an uncertain outcome", async () => {
  const { read, post, chooseMail, session } = fixture();
  const html = await read();
  const body = choice(html);
  const command = body.get("command") ?? "";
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

function choice(html: string) {
  const field = (name: string) => {
    const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
    if (!value) throw new Error("Missing choice");
    return value;
  };
  const command = field("command");
  return new URLSearchParams({ command, csrf: field("csrf") });
}

it("accepts a full 512-byte choice and rejects one extra byte", async () => {
  const { read, post, chooseMail } = fixture();
  const encoded = choice(await read())
    .toString()
    .padEnd(512, "&");
  expect(encoded.length).toBe(512);
  expect((await post(encoded)).status).toBe(303);
  expect((await post(`${encoded}&`)).status).toBe(400);
  expect(chooseMail).toHaveBeenCalledTimes(1);
});

it("retains 64 sessions and evicts the oldest on the 65th", async () => {
  const { read, session, turns } = fixture([]);
  const ids = Array.from({ length: 65 }, () => crypto.randomUUID());
  for (const [i, id] of ids.entries()) {
    session.mockResolvedValue({ id, person: "viewer" });
    await read();
    if (i === 63) expect([...turns.keys()].join() === ids.slice(0, 64).join()).toBe(true);
  }
  expect([...turns.keys()].join() === ids.slice(1).join()).toBe(true);
});

it("rereads a chosen delivery on redirect even with four other stalled workspaces", async () => {
  const { read, post, inboxFor, offline, chooseMail } = fixture(["known", "one", "two", "three", "four"]);
  offline.mockImplementation(() => new Promise<undefined>(() => {}));
  vi.useFakeTimers();
  try {
    const list = read();
    await vi.advanceTimersByTimeAsync(5000);
    const response = await post(choice(await list));
    expect(response.status).toBe(303);
    expect(chooseMail).toHaveBeenCalledTimes(1);
    const selected = {
      ...answer,
      selection: {
        admissionTopology: answer.admissionTopology,
        entry: { ...entry, state: "receipt_acked" },
        closedAt: at,
      },
    };
    inboxFor.mockResolvedValueOnce(selected);
    const detail = read(new URL(response.headers.get("location") ?? "", origin).search);
    await vi.advanceTimersByTimeAsync(5000);
    const html = await detail;
    expect(inboxFor).toHaveBeenCalledTimes(2);
    expect(html.includes("This message is unavailable.")).toBe(false);
    expect(html.includes("<strong>Received</strong>")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
