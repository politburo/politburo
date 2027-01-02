import {
  deliveryId,
  instant,
  messageId,
  type PersonalInbox,
  parsePositionKey,
  positionId,
  type ReplyOutcome,
  topologyName,
} from "@politburo/core";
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
  key: checked(parsePositionKey("app/lead")),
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

function fixture(names = ["known", "private-name", "unchecked-name"], settled = false, owner = false) {
  const session = vi.fn<() => Promise<{ id: string; person: string } | undefined>>();
  session.mockResolvedValue({ id: crypto.randomUUID(), person: "viewer" });
  const inboxFor = vi.fn<() => Promise<PersonalInbox | undefined>>().mockResolvedValue(answer);
  const sendReply = vi.fn(async (): Promise<"sent" | "unconfirmed" | "waiting"> => "sent");
  const replyOutcomeFor = vi.fn(async (): Promise<ReplyOutcome | undefined> => ({ kind: "unknown" }));
  const finishMail = vi.fn(async () => true);
  const chooseMail = vi.fn(async () => true);
  const refused = vi.fn<() => Promise<PersonalInbox | undefined>>().mockResolvedValue(undefined);
  const offline = vi.fn(async (): Promise<undefined> => {
    throw new Error("Offline");
  });
  const directory = {
    session,
    turns: new Map(),
    reports: new InboxReports(),
    candidates: async () => ({ names, settled, owner }),
    workspaces: {
      getByName: (name: string) => ({
        inboxFor: name === "known" ? inboxFor : name === "private-name" ? refused : offline,
        chooseMail,
        finishMail,
        sendReply,
        replyOutcomeFor,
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
    directory,
    read,
    post,
    turns: directory.turns,
    session,
    inboxFor,
    refused,
    offline,
    chooseMail,
    finishMail,
    sendReply,
    replyOutcomeFor,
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
  expect(retry).toContain("Couldn’t reach known");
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
  expect(inboxFor).toHaveBeenCalledWith({
    caller: { kind: "person", id: "viewer" },
    segment: "open",
    topology,
    delivery: "missing",
  });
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
  expect(lost.headers.get("location")).toBe("/workspaces?notice=uncertain&segment=open");
  expect((await read("?notice=uncertain")).includes("Receipt unconfirmed")).toBe(true);
  expect((await post(body)).headers.get("location")).toBe("/workspaces?in=known&delivery=copy&segment=open");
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

const selectedPath = "?in=known&delivery=copy";
const older = { scope: "b".repeat(64), incoming: 4, outgoing: 2 };
function incoming(name: string, sequence: number) {
  return {
    ...entry,
    direction: "incoming" as const,
    sequence,
    otherRecipients: 2,
    delivery: checked(deliveryId(name)),
    message: checked(messageId(name)),
    body: name,
  };
}
function withThread() {
  const selection = {
    admissionTopology: answer.admissionTopology,
    entry: { ...entry, state: "receipt_acked" as const },
    closedAt: at,
  };
  return {
    ...answer,
    selection,
    conversation: {
      admissionTopology: answer.admissionTopology,
      closedAt: at,
      older,
      entries: [
        incoming("unread", 10),
        { ...incoming("waiting", 11), state: "handed_over" as const },
        { ...incoming("copy", 12), state: "receipt_acked" as const },
        { ...incoming("complete", 13), state: "done" as const },
      ],
    },
  };
}
function threadForm(html: string, label: string) {
  for (const match of html.matchAll(/<form method="post" action="([^"]+)"(?: data-receipt="")?>([\s\S]*?)<\/form>/g)) {
    if (
      match[1] &&
      (match[2]?.includes(`>${label}</button>`) ||
        (label === "Mark new messages received" &&
          match[2]?.includes(`aria-label="${label}"`) &&
          match[2].includes("new · Mark received</button>")))
    )
      return { path: match[1].replaceAll("&amp;", "&"), body: choice(match[2]) };
  }
  throw new Error("No matching conversation action");
}
function redirect(response: Response) {
  expect(response.status).toBe(303);
  const url = new URL(response.headers.get("location") ?? "", origin);
  expect([...url.searchParams.keys()].sort()).toEqual(["delivery", "in", "report", "segment"]);
  expect(url.searchParams.get("segment")).toBe("open");
  return url.search;
}

it("marks just the displayed new copies, then retries each unconfirmed copy under its original id", async () => {
  const { read, post, inboxFor, chooseMail, finishMail } = fixture(["known"]);
  const data = withThread();
  inboxFor.mockResolvedValue(data);
  const html = await read(selectedPath);
  expect(html.includes("Everything with me in original")).toBe(true);
  expect(html).toMatch(/<h1 id="thread-title"[^>]*>lead<\/h1>/);
  expect(html.includes("known / original · Closed")).toBe(true);
  expect(html.includes("Session generation 3")).toBe(true);
  expect(html.includes(" · Directive")).toBe(true);
  expect(html.match(/<p class="body">copy<\/p>/g)).toHaveLength(1);
  const form = threadForm(html, "Mark new messages received");
  data.conversation.entries.push(incoming("later", 14));
  chooseMail.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(false);
  const location = redirect(await post(form.body, form.path));
  expect(chooseMail).toHaveBeenCalledTimes(2);
  expect(chooseMail).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      delivery: "unread",
      topology: "current",
      expectedTopology: "original",
      route: "mark_received",
    }),
  );
  expect(chooseMail).toHaveBeenNthCalledWith(2, expect.objectContaining({ delivery: "waiting" }));
  const page = await read(location);
  expect(page.includes("2 messages were marked received.")).toBe(true);
  expect(page.match(/>Try again<\/button>/g)).toHaveLength(2);
  expect(chooseMail).toHaveBeenCalledTimes(2);
  const retry = threadForm(page, "Try again");
  const next = await read(redirect(await post(retry.body, retry.path)));
  expect(chooseMail.mock.calls[2]).toEqual(chooseMail.mock.calls[0]);
  expect(next.includes("1 message marked received.")).toBe(true);
  const last = threadForm(next, "Try again");
  expect((await read(redirect(await post(last.body, last.path)))).includes("2 messages marked received.")).toBe(true);
  expect(chooseMail.mock.calls[3]).toEqual(chooseMail.mock.calls[1]);
  expect(finishMail).not.toHaveBeenCalled();
});

it("keeps Done separate, binds every form to its displayed request and uses a read-only redirect", async () => {
  const { read, post, inboxFor, chooseMail, finishMail, session } = fixture(["known"]);
  inboxFor.mockResolvedValue(withThread());
  const html = await read(selectedPath);
  const form = threadForm(html, "Mark done");
  for (const path of [
    form.path.replace("known", "other"),
    form.path.replace("copy", "other"),
    `${form.path}&history=${older.scope}:4:2`,
  ]) {
    expect((await post(form.body, path)).status).toBe(403);
  }
  for (const text of ["current", "original", "copy", "done"]) {
    const edited = new URLSearchParams(form.body);
    edited.set("command", (edited.get("command") ?? "").replace(text, "changed"));
    expect((await post(edited, form.path)).status).toBe(403);
  }
  expect(finishMail).not.toHaveBeenCalled();
  const url = redirect(await post(form.body, form.path));
  expect((await read(url)).includes("Marked done")).toBe(true);
  expect(finishMail).toHaveBeenCalledTimes(1);
  expect(finishMail).toHaveBeenCalledWith(
    expect.objectContaining({ delivery: "copy", topology: "current", caller: { kind: "person", person: "viewer" } }),
  );
  session.mockResolvedValue({ id: crypto.randomUUID(), person: "viewer" });
  expect((await post(form.body, form.path)).status).toBe(403);
  expect(finishMail).toHaveBeenCalledTimes(1);
  expect(chooseMail).not.toHaveBeenCalled();
});

it("requires a fresh selection and matching session, admission, history and recorded topology for reports", async () => {
  const { read, post, inboxFor, chooseMail, session } = fixture(["known"]);
  const data = withThread();
  inboxFor.mockResolvedValue(data);
  chooseMail.mockResolvedValueOnce(false);
  const form = threadForm(await read(selectedPath), "Mark new messages received");
  const url = redirect(await post(form.body, form.path));
  const unavailable = async (path: string) => {
    const html = await read(path);
    expect(html.includes("Result unconfirmed")).toBe(true);
    expect(html.includes("Try again")).toBe(false);
  };
  inboxFor.mockResolvedValueOnce(undefined);
  const lost = await read(url);
  expect(lost.includes("Try again") || lost.includes("known") || lost.includes("A private copy")).toBe(false);
  await unavailable(`${url}&history=${older.scope}:4:2`);
  const different = { ...data, conversation: { ...data.conversation, admissionTopology: topology } };
  inboxFor.mockResolvedValueOnce(different);
  await unavailable(url);
  for (const change of [{ topology: answer.admissionTopology }, { delivery: checked(deliveryId("other")) }]) {
    const other = { ...data, selection: { ...data.selection, entry: { ...data.selection.entry, ...change } } };
    inboxFor.mockResolvedValueOnce(other);
    await unavailable(change.delivery ? url.replace("copy", "other") : url);
  }
  session.mockResolvedValue({ id: crypto.randomUUID(), person: "viewer" });
  await unavailable(url);
  expect(chooseMail).toHaveBeenCalledTimes(2);
});

it("stops on the signed-out page if the session expires between receipts", async () => {
  const { read, post, inboxFor, chooseMail, session } = fixture(["known"]);
  const viewer = { id: crypto.randomUUID(), person: "viewer" };
  session.mockResolvedValue(viewer);
  inboxFor.mockResolvedValue(withThread());
  const form = threadForm(await read(selectedPath), "Mark new messages received");
  session.mockResolvedValueOnce(viewer).mockResolvedValueOnce(viewer).mockResolvedValueOnce(undefined);
  const response = await post(form.body, form.path);
  expect(response.status).toBe(401);
  const page = await response.text();
  expect(page).toContain("One team of coding agents");
  expect(page).not.toContain("Open a new link");
  expect(page).not.toContain("A private copy");
  expect(chooseMail).toHaveBeenCalledTimes(1);
  expect(chooseMail).toHaveBeenCalledWith(expect.objectContaining({ delivery: "unread" }));
});

it("accepts a full page and a pinned New copy at 8192 bytes and refuses another byte", async () => {
  const { read, post, inboxFor, chooseMail } = fixture(["known"]);
  const data = withThread();
  const entries = Array.from({ length: 50 }, (_, i) => incoming(`item-${i}`, i + 20));
  const full = {
    ...data,
    selection: { ...data.selection, entry },
    conversation: { ...data.conversation, entries },
  };
  inboxFor.mockResolvedValue(full);
  const form = threadForm(await read(selectedPath), "Mark new messages received");
  const body = form.body.toString().padEnd(8192, "&");
  expect(body.length).toBe(8192);
  expect((await post(body, form.path)).status).toBe(303);
  expect(chooseMail).toHaveBeenCalledTimes(51);
  for (const { delivery } of [entry, ...entries])
    expect(chooseMail).toHaveBeenCalledWith(expect.objectContaining({ delivery }));
  expect((await post(`${body}&`, form.path)).status).toBe(400);
  expect(chooseMail).toHaveBeenCalledTimes(51);
});

it("expires and evicts bounded reports without replaying any command", async () => {
  const { read, post, inboxFor, chooseMail, reports } = fixture(["known"]);
  inboxFor.mockResolvedValue(withThread());
  const form = threadForm(await read(selectedPath), "Mark new messages received");
  const url = redirect(await post(form.body, form.path));
  const record = { binding: "other", action: "receive" as const, count: 1, failures: [] };
  expect(() => reports.save({ ...record, count: 52 })).toThrow("Invalid receipt report");
  for (let n = 0; n < 63; n++) reports.save(record);
  expect((await read(url)).includes("2 messages marked received.")).toBe(true);
  reports.save(record);
  expect((await read(url)).includes("Result unconfirmed")).toBe(true);
  vi.useFakeTimers();
  try {
    const next = redirect(await post(form.body, form.path));
    vi.advanceTimersByTime(299999);
    expect((await read(next)).includes("2 messages marked received.")).toBe(true);
    vi.advanceTimersByTime(1);
    expect((await read(next)).includes("Result unconfirmed")).toBe(true);
    expect(chooseMail).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves the selected copy once on empty history pages and keeps both cursors independent", async () => {
  const { inboxFor, read } = fixture(["known"]);
  const data = withThread();
  data.conversation.entries.length = 0;
  inboxFor.mockResolvedValue(data);
  const html = await read(`${selectedPath}&before=known:${"a".repeat(64)}:100:10&history=${older.scope}:4:2`);
  expect(html.includes("Back to chosen message")).toBe(true);
  expect(html.includes("Older messages")).toBe(true);
  expect(html.includes("Latest messages")).toBe(true);
  expect(inboxFor).toHaveBeenCalledWith(
    expect.objectContaining({ history: older, before: { scope: "a".repeat(64), at: 100, sequence: 10 } }),
  );
});

it("keeps the retry bound to a copy pushed off the page and leaves a later copy untouched", async () => {
  const { read, post, inboxFor, chooseMail } = fixture(["known"]);
  const data = withThread();
  inboxFor.mockResolvedValue(data);
  chooseMail.mockResolvedValueOnce(false);
  const form = threadForm(await read(selectedPath), "Mark new messages received");
  const url = redirect(await post(form.body, form.path));
  data.conversation.entries.shift();
  data.conversation.entries.push(incoming("later", 15));
  const retry = threadForm(await read(url), "Try again for delivery unread");
  expect(chooseMail).toHaveBeenCalledTimes(2);
  expect((await post(retry.body, retry.path)).status).toBe(303);
  expect(chooseMail).toHaveBeenCalledTimes(3);
  expect(chooseMail.mock.calls[2]).toEqual(chooseMail.mock.calls[0]);
});

it("resets only history on widening and carries the scope through paging and receipt", async () => {
  const { read, post, inboxFor, chooseMail } = fixture(["known"]);
  inboxFor.mockResolvedValue(withThread());
  const listBoundary = `&before=known:${"a".repeat(64)}:100:10`;
  const history = `&history=${older.scope}:4:2`;
  const narrow = await read(selectedPath + listBoundary + history);
  const link = /href="([^"]+)" aria-label="Everything with me in original">known \/ original/.exec(narrow)?.[1];
  if (!link) throw new Error("Missing wider view");
  const wider = new URL(link.replaceAll("&amp;", "&"), origin);
  expect(wider.searchParams.has("history")).toBe(false);
  expect(wider.searchParams.has("before")).toBe(true);
  expect(wider.searchParams.get("everything")).toBe("1");
  const html = await read(wider.search + history);
  expect(html).toMatch(/<h1 id="thread-title"[^>]*>With me<\/h1>/);
  expect(inboxFor).toHaveBeenLastCalledWith(expect.objectContaining({ everything: true, history: older }));
  const form = threadForm(html, "Mark new messages received");
  expect((await post(form.body, form.path.replace("everything=1", "everything=0"))).status).toBe(403);
  expect(chooseMail).not.toHaveBeenCalled();
  const response = await post(form.body, form.path);
  const redirected = new URL(response.headers.get("location") ?? "", origin);
  expect(redirected.searchParams.get("everything")).toBe("1");
  expect(redirected.searchParams.get("history")).toBe(`${older.scope}:4:2`);
  redirected.searchParams.delete("everything");
  expect((await read(redirected.search)).includes("Result unconfirmed")).toBe(true);
});

it("uses With me directly when the selected sender has no position", async () => {
  const { read, inboxFor } = fixture(["known"]);
  const data = withThread();
  const personal = {
    ...data,
    selection: {
      ...data.selection,
      entry: { ...data.selection.entry, sender: { kind: "person" as const, person: "another" } },
    },
  };
  inboxFor.mockResolvedValue(personal);
  const html = await read(selectedPath);
  expect(html).toMatch(/<h1 id="thread-title"[^>]*>With me<\/h1>/);
  expect(html.includes("Everything with me")).toBe(false);
});

function composer(html: string) {
  const section = html.split('class="composer"')[1]?.split("</form>")[0];
  if (!section) throw new Error("Expected inline reply");
  return new URLSearchParams(
    Array.from(section.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g), (m) => [
      m[1] ?? "",
      m[2] ?? "",
    ]),
  );
}
it("offers one immediate reply only to the selected session, binding its generation and source", async () => {
  const { read, post, sendReply, chooseMail, inboxFor } = fixture(["known"]);
  const data = withThread();
  inboxFor.mockResolvedValue(data);
  const html = await read(selectedPath);
  expect(html.match(/class="composer"/g)).toHaveLength(1);
  expect(html.includes('placeholder="Reply to app/lead"')).toBe(true);
  expect(html.includes("Sending also marks")).toBe(false);
  const form = composer(html);
  form.set("kind", "inform");
  form.set("action", "send");
  form.set("body", "Answer");
  form.set("reference", "invalid");
  const path = "/workspaces?reply=1";
  const invalid = await (await post(form, path)).text();
  expect(invalid.includes('aria-invalid="true"')).toBe(true);
  expect(sendReply).not.toHaveBeenCalled();
  form.set("reference", "urn:print:17");
  for (const field of ["command", "csrf", "body"]) {
    const bad = new URLSearchParams(form);
    if (field === "body") bad.append(field, "duplicate");
    else bad.set(field, "changed");
    expect((await post(bad, path)).status).toBe(403);
  }
  const response = await post(form, path);
  expect(response.status).toBe(303);
  const sent = await read(new URL(response.headers.get("location") ?? "", origin).search);
  expect(sent.includes('data-state="sent"')).toBe(true);
  expect(sent.includes('id="selected-copy"')).toBe(true);
  expect(sendReply).toHaveBeenCalledTimes(1);
  expect(sendReply).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        source: "copy",
        body: "Answer",
        reference: "urn:print:17",
        to: { kind: "session", position: "lead", generation: 3 },
      }),
    }),
  );
  expect(chooseMail).not.toHaveBeenCalled();
  const personal = {
    ...data,
    selection: { ...data.selection, entry: { ...entry, sender: { kind: "person" as const, person: "someone" } } },
  };
  inboxFor.mockResolvedValue(personal);
  expect((await read(selectedPath)).includes('class="composer"')).toBe(false);
});
it("keeps the verified key and original attempt across a lost response, mismatch and identical retry", async () => {
  const { read, post, sendReply, replyOutcomeFor, inboxFor, session } = fixture(["known"]);
  const position = checked(positionId("f0989320-2879-4efa-a751-2d67b64f97e4"));
  const copy = { ...entry, sender: { ...entry.sender, position } };
  const data = withThread();
  const thread = {
    ...data,
    selection: { ...data.selection, entry: copy },
    conversation: { ...data.conversation, entries: [] },
  };
  inboxFor.mockResolvedValue(thread);
  const html = await read(selectedPath);
  expect(html.includes("Sending also marks")).toBe(true);
  const draft = composer(html);
  draft.set("body", "Ready");
  draft.set("reference", "");
  draft.set("kind", "direct");
  const submit = async (form: URLSearchParams, action: string) => {
    form.set("action", action);
    return post(form, "/workspaces?reply=1");
  };
  const recover = new URLSearchParams(draft);
  recover.set("reference", "bad");
  recover.set("attempt", draft.get("command")?.split(":").at(-1) ?? "");
  replyOutcomeFor.mockResolvedValueOnce({ kind: "changed" });
  expect((await (await submit(recover, "recover")).text()).includes('data-state="pending"')).toBe(true);
  const correction = await (await submit(recover, "recover")).text();
  expect(correction.includes('data-state="reference"')).toBe(true);
  expect(correction.includes('value="bad"')).toBe(true);
  expect(sendReply).not.toHaveBeenCalled();
  sendReply.mockRejectedValueOnce(new Error("Lost"));
  replyOutcomeFor.mockResolvedValueOnce(undefined);
  inboxFor.mockRejectedValueOnce(new Error("Offline"));
  const lost = await (await submit(draft, "send")).text();
  expect(lost.includes("This message is unavailable")).toBe(true);
  expect(lost.includes("Ready")).toBe(true);
  expect(lost.includes("Check result")).toBe(true);
  expect(lost.includes("A private copy")).toBe(false);
  expect(lost.includes("Send reply")).toBe(false);
  expect(lost.includes("Send unconfirmed")).toBe(true);
  expect(lost.includes("Retry identical reply")).toBe(false);
  expect((await submit(composer(lost), "send")).status).toBe(403);
  inboxFor.mockResolvedValueOnce(undefined);
  replyOutcomeFor.mockResolvedValueOnce(undefined);
  const denied = await (await submit(composer(lost), "check")).text();
  expect(denied.includes("Check result")).toBe(true);
  expect(denied.includes("Send reply")).toBe(false);
  expect(denied.includes("A private copy")).toBe(false);
  expect((await submit(composer(denied), "retry")).status).toBe(403);
  const edited = composer(denied);
  edited.set("body", "Changed");
  expect((await submit(edited, "check")).status).toBe(403);
  inboxFor.mockRejectedValueOnce(new Error("Offline"));
  const missing = await (await submit(composer(denied), "check")).text();
  expect(missing.includes("Check result")).toBe(true);
  expect(missing.includes("Retry identical reply")).toBe(false);
  for (const outcome of [
    { kind: "sent", message: checked(messageId("sent")), deliveries: [checked(deliveryId("delivered"))] },
    { kind: "refused", error: { code: "message_recipient_session_not_current" } },
  ] as const) {
    replyOutcomeFor.mockResolvedValueOnce(outcome);
    inboxFor.mockRejectedValueOnce(new Error("Offline"));
    const result = await (await submit(composer(missing), "check")).text();
    expect(result.includes(outcome.kind === "sent" ? "Reply sent." : "new session")).toBe(true);
    expect(result.includes("Ready")).toBe(true);
    expect(result.includes("A private copy")).toBe(false);
    expect(result.includes("Send reply")).toBe(false);
    expect(result.includes("Check result")).toBe(false);
    expect(result.includes("Retry identical reply")).toBe(false);
  }
  replyOutcomeFor.mockResolvedValueOnce({ kind: "changed" });
  const changed = await (await submit(composer(lost), "check")).text();
  expect(changed.includes("Retry identical reply")).toBe(false);
  const unknown = await (await submit(composer(changed), "check")).text();
  expect(unknown.indexOf("Check result")).toBeLessThan(unknown.indexOf("Retry identical reply"));
  const retry = composer(unknown);
  retry.set("body", "Other");
  expect((await submit(retry, "retry")).status).toBe(403);
  sendReply.mockResolvedValueOnce("unconfirmed");
  replyOutcomeFor.mockResolvedValueOnce({ kind: "refused", error: { code: "message_recipient_session_not_current" } });
  const refused = await (await submit(composer(unknown), "retry")).text();
  expect(sendReply.mock.calls[1]).toEqual(sendReply.mock.calls[0]);
  expect(refused.includes("app/lead")).toBe(true);
  expect(refused.includes("Ready</textarea>")).toBe(true);
  expect(refused.includes("new session")).toBe(true);
  expect(composer(refused).get("command") === draft.get("command")).toBe(false);
  replyOutcomeFor.mockImplementationOnce(async () => {
    session.mockResolvedValue({ id: crypto.randomUUID(), person: "other" });
    return undefined;
  });
  inboxFor.mockResolvedValueOnce(undefined);
  const switched = await submit(composer(lost), "check");
  expect(switched.status).toBe(401);
  expect((await switched.text()).includes("Ready")).toBe(false);
});

it("keeps the encoded reply form bound at exactly 512 KiB", async () => {
  const { read, post, inboxFor, sendReply } = fixture(["known"]);
  inboxFor.mockResolvedValue(withThread());
  const form = composer(await read(selectedPath));
  form.set("kind", "inform");
  form.set("action", "send");
  form.set("reference", "");
  form.set("body", "字".repeat(55000));
  const path = "/workspaces?reply=1";
  const exact = form.toString().padEnd(512 * 1024, "x");
  expect((await post(exact, path)).status).toBe(200);
  expect((await post(`${exact}x`, path)).status).toBe(400);
  expect(sendReply).not.toHaveBeenCalled();
});

function replyForm(html: string) {
  const action = html.match(/<form class="composer"[^>]* action="([^"]+)"/)?.[1];
  if (!action) throw new Error("Missing reply action");
  const body = composer(html);
  body.set("kind", "inform");
  body.set("body", "Keep this off the URL");
  body.set("reference", "urn:private:example");
  body.set("action", "send");
  return { path: action.replaceAll("&amp;", "&"), body };
}
const boundary = `known:${"a".repeat(64)}:100:10`;
it.each([
  "workspace=known",
  "workspace=known&topology=original",
  `workspace=known&topology=original&before=${boundary}`,
])("keeps %s on Send, reload and Back with no other workspace call", async (query) => {
  const { read, post, inboxFor, refused, sendReply, replyOutcomeFor } = fixture(["known", "private-name"]);
  inboxFor.mockResolvedValue(withThread());
  refused.mockResolvedValue({
    ...answer,
    entries: [{ ...entry, workspace: "private-name", body: "Other workspace mail" }],
  });
  const form = replyForm(await read(`${selectedPath}&${query}`));
  inboxFor.mockClear();
  const response = await post(form.body, form.path);
  expect(sendReply).toHaveBeenCalledTimes(1);
  expect(refused).not.toHaveBeenCalled();
  expect(inboxFor).not.toHaveBeenCalled();
  expect(response.status).toBe(303);
  const url = new URL(response.headers.get("location") ?? "", origin);
  expect(url.href).not.toContain("Keep");
  expect(url.href).not.toContain("private");
  const filters = new URLSearchParams(
    query.includes("before=") || query.includes("segment=") ? query : `segment=open&${query}`,
  );
  for (const [key, value] of filters) {
    expect(new URL(form.path, origin).searchParams.get(key)).toBe(value);
    expect(url.searchParams.get(key)).toBe(value);
  }
  for (let n = 1; n <= 2; n++) {
    const html = await read(url.search);
    expect(html.includes("Reply sent.")).toBe(true);
    expect(html.includes("Other workspace mail")).toBe(false);
    expect(html.includes(`href="/workspaces?${filters.toString().replaceAll("&", "&amp;")}#`)).toBe(true);
    expect(inboxFor).toHaveBeenCalledTimes(n);
    expect(inboxFor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ...(filters.has("topology") ? { topology: "original" } : {}),
        ...(filters.has("before") ? { before: { scope: "a".repeat(64), at: 100, sequence: 10 } } : {}),
      }),
    );
  }
  await read(`?${filters}`);
  expect(inboxFor).toHaveBeenCalledTimes(3);
  expect(refused).not.toHaveBeenCalled();
  expect(sendReply).toHaveBeenCalledTimes(1);
  expect(replyOutcomeFor).not.toHaveBeenCalled();
});

const filtered = `&workspace=known&topology=original&before=${boundary}`;
it("rejects malformed or conflicting reply filters before calling a workspace", async () => {
  const { read, post, inboxFor, refused, sendReply } = fixture();
  inboxFor.mockResolvedValue(withThread());
  const { body } = replyForm(await read(selectedPath + filtered));
  inboxFor.mockClear();
  for (const query of [
    "before=bad",
    "topology=bad!",
    "workspace=bad!",
    "workspace=known&workspace=other",
    "segment=done&segment=open",
    "segment=sent",
    "reply=1",
    "conversation=1",
  ]) {
    expect((await post(body, `/workspaces?reply=1&${query}`)).status).toBe(400);
  }
  expect((await post(body, "/workspaces?reply=1&workspace=private-name")).status).toBe(403);
  expect(sendReply).not.toHaveBeenCalled();
  expect(inboxFor).not.toHaveBeenCalled();
  expect(refused).not.toHaveBeenCalled();
});
it("keeps correction, unavailable Check result and identical retry scoped", async () => {
  const { read, post, inboxFor, refused, sendReply, replyOutcomeFor } = fixture();
  inboxFor.mockResolvedValue(withThread());
  const { body, path } = replyForm(await read(selectedPath + filtered));
  const inline = async (form: URLSearchParams, action: string) => {
    form.set("action", action);
    const response = await post(form, path);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(replyForm(html).path).toBe(path);
    expect(html.includes("private-name")).toBe(false);
    return composer(html);
  };
  body.set("reference", "bad");
  const corrected = await inline(body, "send");
  corrected.set("kind", "inform");
  corrected.set("body", "Keep this off the URL");
  corrected.set("reference", "urn:print:17");
  sendReply.mockRejectedValueOnce(new Error("Lost"));
  replyOutcomeFor.mockResolvedValueOnce(undefined);
  inboxFor.mockResolvedValueOnce(undefined);
  const pending = await inline(corrected, "send");
  inboxFor.mockRejectedValueOnce(new Error("Offline"));
  replyOutcomeFor.mockResolvedValueOnce(undefined);
  const check = await inline(pending, "check");
  const retry = await inline(check, "check");
  expect(sendReply).toHaveBeenCalledTimes(1);
  retry.set("action", "retry");
  const result = await post(retry, path);
  expect(result.status).toBe(303);
  expect(sendReply.mock.calls[1]).toEqual(sendReply.mock.calls[0]);
  const url = new URL(result.headers.get("location") ?? "", origin);
  expect(url.searchParams.get("before")).toBe(boundary);
  expect((await read(url.search)).includes("Reply sent.")).toBe(true);
  expect(sendReply).toHaveBeenCalledTimes(2);
  expect(refused).not.toHaveBeenCalled();
});
it("binds confirmation to person, session, source and page and forgets evicted reports", async () => {
  const { read, post, inboxFor, sendReply, session, reports } = fixture(["known"]);
  inboxFor.mockResolvedValue(withThread());
  const original = await session();
  if (!original) throw new Error("Missing session");
  const { body, path } = replyForm(await read(selectedPath + filtered));
  const result = await post(body, path);
  const url = new URL(result.headers.get("location") ?? "", origin);
  const missing = async (search = url.search) => {
    const html = await read(search);
    expect(html.includes("Reply sent.")).toBe(false);
    expect(html.includes("Result unconfirmed")).toBe(true);
    expect(html.includes("Keep this off")).toBe(false);
  };
  // A different topology has no matching rows. The selected detail
  // is requested separately and still needs its own confirmation.
  inboxFor.mockResolvedValueOnce({ ...withThread(), entries: [], unread: 0 });
  await missing(url.search.replace("original", "other"));
  await missing(url.search.replace("delivery=copy", "delivery=other"));
  session.mockResolvedValue({ ...original, person: "someone" });
  await missing();
  session.mockResolvedValue({ ...original, id: crypto.randomUUID() });
  await missing();
  session.mockResolvedValue(original);
  expect((await read(url.search)).includes("Reply sent.")).toBe(true);
  for (let i = 0; i < 64; i++) reports.save({ action: "receive", count: 1, failures: [], binding: "other" });
  await missing();
  expect(sendReply).toHaveBeenCalledTimes(1);
});

it("keeps both eligible workspaces and both Older cursors for a topology alone", async () => {
  const { read, post, inboxFor, refused, sendReply } = fixture(["known", "private-name"]);
  inboxFor.mockResolvedValue({ ...withThread(), more: false });
  refused.mockResolvedValue({
    ...answer,
    entries: [{ ...entry, workspace: "private-name", body: "Also in this topology" }],
  });
  const second = boundary.replace("known", "private-name").replace("100:10", "99:4");
  const { body, path } = replyForm(await read(`${selectedPath}&topology=original&before=${boundary}&before=${second}`));
  inboxFor.mockClear();
  refused.mockClear();
  const result = await post(body, path);
  expect(result.status).toBe(303);
  const url = new URL(result.headers.get("location") ?? "", origin);
  expect(url.searchParams.getAll("before")).toEqual([boundary, second]);
  expect(url.searchParams.has("workspace")).toBe(false);
  expect((await read(url.search)).includes("Also in this topology")).toBe(true);
  for (const [readMail, at, sequence] of [
    [inboxFor, 100, 10],
    [refused, 99, 4],
  ] as const) {
    expect(readMail).toHaveBeenCalledTimes(1);
    expect(readMail).toHaveBeenCalledWith(
      expect.objectContaining({ topology: "original", before: { scope: "a".repeat(64), at, sequence } }),
    );
  }
  expect(sendReply).toHaveBeenCalledTimes(1);
});

it("discards a late answer without signing out or overwriting newer progress", async () => {
  const { read, inboxFor, turns, sendReply, refused } = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  inboxFor.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return withThread();
  });
  const first = read(selectedPath + filtered);
  await started.promise;
  inboxFor.mockResolvedValueOnce(undefined);
  await read(selectedPath + filtered);
  const latest = [...turns.values()][0];
  release.resolve();
  const html = await first;
  expect(html.includes("One team of coding agents")).toBe(false);
  expect(html.includes("A private copy")).toBe(false);
  expect([...turns.values()][0] === latest).toBe(true);
  expect(html.includes("Reload inbox")).toBe(true);
  const link = html.match(/href="(\/workspaces[^"]*)"/)?.[1];
  const url = new URL(link?.replaceAll("&amp;", "&") ?? "", origin);
  expect(url.searchParams.get("workspace")).toBe("known");
  expect(url.searchParams.get("before")).toBe(boundary);
  expect(url.searchParams.get("topology")).toBe("original");
  await read(url.search);
  expect(sendReply).not.toHaveBeenCalled();
  expect(refused).not.toHaveBeenCalled();
});

it("expires a waiting reply after five minutes without replay or draft content", async () => {
  const { read, post, inboxFor, sendReply } = fixture(["known"]);
  inboxFor.mockResolvedValue(withThread());
  sendReply.mockResolvedValueOnce("waiting");
  const { body, path } = replyForm(await read(selectedPath + filtered));
  vi.useFakeTimers();
  try {
    const result = await post(body, path);
    expect(result.status).toBe(303);
    const url = new URL(result.headers.get("location") ?? "", origin);
    vi.advanceTimersByTime(299999);
    inboxFor.mockResolvedValueOnce(undefined);
    const html = await read(url.search);
    expect(html.includes("Reply waiting for reopening.")).toBe(true);
    expect(html.includes("Keep this off") || html.includes("urn:private") || html.includes("A private copy")).toBe(
      false,
    );
    vi.advanceTimersByTime(1);
    expect((await read(url.search)).includes("Result unconfirmed")).toBe(true);
    expect(sendReply).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

function backFromUnavailable(html: string) {
  const path = html.match(/class="mail-back" href="([^"]+)"/)?.[1];
  if (!path) throw new Error("Missing Back");
  const url = new URL(path.replaceAll("&amp;", "&"), origin);
  expect(url.searchParams.get("workspace")).toBe("known");
  expect(url.searchParams.get("topology")).toBe("original");
  expect(url.searchParams.get("before")).toBe(boundary);
  return url.search;
}
it.each(["correction", "eviction"])("keeps Back scoped after %s when the mailbox refuses the refresh", async (mode) => {
  const { inboxFor, read, post, reports, refused, sendReply } = fixture();
  inboxFor.mockResolvedValue(withThread());
  const { body, path } = replyForm(await read(selectedPath + filtered));
  inboxFor.mockResolvedValueOnce(undefined);
  let html: string;
  if (mode === "correction") {
    body.set("reference", "bad");
    html = await (await post(body, path)).text();
  } else {
    const response = await post(body, path);
    for (let i = 0; i < 64; i++) reports.save({ action: "done", binding: "other", count: 1, failures: [] });
    html = await read(new URL(response.headers.get("location") ?? "", origin).search);
  }
  expect(html.includes("A private copy") || html.includes("Couldn’t reach known")).toBe(false);
  await read(backFromUnavailable(html));
  expect(refused).not.toHaveBeenCalled();
  expect(sendReply).toHaveBeenCalledTimes(mode === "correction" ? 0 : 1);
});
it.each(["workspace", "topology"])(
  "keeps the exact no-script attempt and %s cursors when another tab supersedes Send",
  async (mode) => {
    const { read, post, inboxFor, sendReply, replyOutcomeFor, refused, turns } = fixture(["known", "private-name"]);
    inboxFor.mockResolvedValue(withThread());
    const second = boundary.replace("known", "private-name").replace("100:10", "99:4");
    const query = mode === "workspace" ? filtered : `&topology=original&before=${boundary}&before=${second}`;
    refused.mockResolvedValue({
      ...answer,
      entries: [{ ...entry, workspace: "private-name", body: "Other mailbox body" }],
    });
    const { path, body } = replyForm(await read(selectedPath + query));
    const start = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    inboxFor.mockImplementationOnce(async () => {
      start.resolve();
      await resume.promise;
      return withThread();
    });
    sendReply.mockResolvedValueOnce("unconfirmed");
    replyOutcomeFor.mockResolvedValueOnce(undefined);
    const sending = post(body, path);
    await start.promise;
    inboxFor.mockResolvedValueOnce(undefined);
    await read(selectedPath + filtered);
    const latest = [...turns.values()][0];
    resume.resolve();
    const stale = await (await sending).text();
    expect([...turns.values()][0] === latest).toBe(true);
    expect(
      stale.includes("A private copy") || stale.includes("Send reply") || stale.includes("Retry identical reply"),
    ).toBe(false);
    expect(stale.includes("Check result")).toBe(true);
    expect(stale.includes("Other mailbox body") || stale.includes('value="private-name"')).toBe(false);
    const action = replyForm(stale).path;
    expect(action).toBe(path);
    const back = stale.match(/class="mail-back" href="([^"]+)"/)?.[1];
    if (!back) throw new Error("Missing Back");
    const url = new URL(back.replaceAll("&amp;", "&"), origin);
    expect(url.searchParams.getAll("before")).toEqual(mode === "workspace" ? [boundary] : [boundary, second]);
    await read(url.search);
    const check = composer(stale);
    check.set("action", "check");
    replyOutcomeFor.mockResolvedValueOnce({
      kind: "sent",
      message: checked(messageId("sent")),
      deliveries: [checked(deliveryId("delivered"))],
    });
    const result = await (await post(check, action)).text();
    expect(result.includes("Reply sent.")).toBe(true);
    expect(replyOutcomeFor.mock.calls[1]).toEqual(sendReply.mock.calls[0]);
    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(replyForm(result).path).toBe(path);
    if (mode === "workspace") expect(refused).not.toHaveBeenCalled();
    else {
      expect(refused).toHaveBeenCalledTimes(4);
      expect(refused).toHaveBeenLastCalledWith(
        expect.objectContaining({ topology: "original", before: { scope: "a".repeat(64), at: 99, sequence: 4 } }),
      );
    }
  },
);

it("names hinted failures, discards refused answers and only warns the owner in Help", async () => {
  const { read, inboxFor, offline } = fixture(["known", "private-name", "unchecked-name"], true, true);
  const html = await read();
  expect(html).toContain("1 unread, and unchecked-name was not reached");
  expect(html).toContain("Couldn’t reach unchecked-name");
  expect(html).not.toContain("private-name");
  expect(html).not.toContain("Known workspaces");
  const help = html.split('<details class="mail-help">')[1]?.split("</details>")[0];
  expect(help).toContain('<summary aria-label="Help">');
  expect(help).toContain("Older workspaces");
  const filtered = await read("?workspace=known&topology=original");
  expect(offline).toHaveBeenCalledTimes(1);
  expect(filtered).toContain("1 unread");
  inboxFor.mockResolvedValueOnce(undefined);
  const denied = await read("?in=known&delivery=copy");
  expect(denied).toContain("This message is unavailable.");
  expect(denied).not.toContain("A private copy");
  expect(denied).not.toContain("1 unread");
  expect(denied).not.toContain('value="known"');
});

it("distinguishes a complete empty scope from a gap and a zero subtotal", async () => {
  const empty = await fixture([], true).read();
  expect(empty).not.toContain("0 unread");
  expect(empty).not.toContain("Older workspaces");
  expect(empty).not.toContain("Couldn’t load mail");
  const gap = await fixture(["unchecked-name"], true).read();
  expect(gap).toContain("Couldn’t load mail");
  expect(gap).not.toContain("0 unread");
  const { read, inboxFor } = fixture(["known"]);
  inboxFor.mockResolvedValueOnce({ ...answer, entries: [], unread: 0 });
  const filling = await read();
  expect(filling).toContain("0 unread, and some workspaces haven’t answered");
  expect(filling).toContain("Some workspaces haven’t answered");
  expect(filling).not.toContain("Older workspaces");
});

type Live = {
  reportsCapacity: boolean;
  coverage: "known" | "subtotal" | "unavailable";
  continuity: string;
  form: { page: string; revision: number; csrf: string; snapshot: string; missing: string };
  refresh: string;
  sockets: { workspace: string; address: string }[];
};
function formOf(tab: Live, fields: Record<string, string> = {}) {
  return new URLSearchParams({ ...tab.form, revision: String(tab.form.revision), workspace: "known", ...fields });
}
it("keeps two tabs independent after silence and refreshes just the authorised contribution", async () => {
  const { read, post, inboxFor, refused, offline, turns } = fixture();
  const open = async (): Promise<Live> => JSON.parse(await read("?live=open&topology=original"));
  expect(turns.size).toBe(0);
  const first = await open(),
    second = await open();
  expect(turns.size).toBe(0);
  expect(first.reportsCapacity).toBe(true);
  expect(first.sockets).toEqual([{ workspace: "known", address: "/workspaces?live=socket&workspace=known" }]);
  expect(first.form.page === second.form.page).toBe(false);
  expect(JSON.stringify(first)).not.toContain(entry.body);
  turns.clear();
  inboxFor.mockClear();
  refused.mockClear();
  offline.mockClear();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 3600000);
    for (const tab of [first, second]) {
      const response = await post(formOf(tab), tab.refresh);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const result = await response.json<{ form: { revision: number }; parent: number; entries: unknown[] }>();
      expect(result.parent).toBe(0);
      expect(result.form.revision).toBe(1);
      expect(result.entries).toEqual([entry]);
    }
  } finally {
    vi.useRealTimers();
  }
  expect(inboxFor).toHaveBeenCalledTimes(2);
  expect(inboxFor).toHaveBeenCalledWith({ caller: { kind: "person", id: "viewer" }, segment: "open", topology });
  expect(refused).not.toHaveBeenCalled();
  expect(offline).not.toHaveBeenCalled();
});

it("checks the exact page, filter, revision and form before reading a workspace", async () => {
  const { read, post, inboxFor, refused } = fixture(["known"], true);
  const tab: Live = JSON.parse(await read("?live=open"));
  inboxFor.mockClear();
  for (const bad of [{ csrf: "0".repeat(64) }, { page: crypto.randomUUID() }, { missing: "private-name" }]) {
    expect((await post(formOf(tab, bad), tab.refresh)).status).toBe(403);
  }
  expect((await post(formOf(tab), `${tab.refresh}&topology=other`)).status).toBe(403);
  expect((await post(formOf(tab, { revision: "1" }), tab.refresh)).status).toBe(409);
  expect((await post(formOf(tab, { workspace: "private-name" }), tab.refresh)).status).toBe(409);
  const duplicate = formOf(tab);
  duplicate.append("workspace", "known");
  expect((await post(duplicate, tab.refresh)).status).toBe(400);
  expect(inboxFor).not.toHaveBeenCalled();
  expect(refused).not.toHaveBeenCalled();
});

it("removes a refused workspace, and discards a read if the session ends in flight", async () => {
  const { read, post, inboxFor, session } = fixture(["known"], true);
  const tab: Live = JSON.parse(await read("?live=open"));
  inboxFor.mockResolvedValueOnce(undefined);
  const dropped = await post(formOf(tab), tab.refresh);
  expect(dropped.status).toBe(200);
  const result = await dropped.json<Live & { removed: boolean; entries: unknown[] }>();
  expect(result.removed).toBe(true);
  expect(result.entries).toEqual([]);
  expect((await post(formOf(result), tab.refresh)).status).toBe(409);
  inboxFor.mockImplementationOnce(async () => {
    session.mockResolvedValue(undefined);
    return answer;
  });
  const invalid = await post(formOf(tab), tab.refresh);
  expect(invalid.status).toBe(401);
  expect(await invalid.text()).toBe("");
});

it("excludes unchecked navigation and preserves a form response already in progress", async () => {
  const { turns, session, read } = fixture(["known", "private-name"], true);
  const viewer = await session();
  if (!viewer) throw new Error("Missing test session");
  const turn = { progress: undefined };
  turns.set(viewer.id, turn);
  const raw = await read(`?live=open&before=private-name:${"a".repeat(64)}:100:10`);
  expect(turns.get(viewer.id) === turn).toBe(true);
  expect(raw.includes("private-name")).toBe(false);
});

it("identifies the exact parent when two replies have the same revision", async () => {
  const { read, post, inboxFor } = fixture(["known"], true);
  const initial: Live = JSON.parse(await read("?live=open"));
  async function refresh(tab: Live) {
    const response = await post(formOf(tab), initial.refresh);
    expect(response.status).toBe(200);
    const child = await response.json<{ form: Live["form"]; parentProof: string }>();
    expect(typeof child.parentProof === "string" && child.parentProof === tab.form.csrf).toBe(true);
    return { ...initial, form: child.form };
  }
  const left = await refresh(initial);
  inboxFor.mockResolvedValue({ ...answer, unread: 2 });
  const right = await refresh(initial);
  expect(left.form.revision).toBe(1);
  expect(right.form.revision).toBe(1);
  expect(left.form.csrf === right.form.csrf).toBe(false);
  await refresh(left);
  await refresh(right);
});

it("keeps the exact Older boundary and topology on successive targeted reads", async () => {
  const { read, post, inboxFor, refused, offline } = fixture();
  const before = { scope: entry.cursor.scope, at: checked(instant(43210)), sequence: 23 };
  const initial: Live = JSON.parse(
    await read(`?live=open&topology=original&before=known:${before.scope}:${before.at}:${before.sequence}`),
  );
  inboxFor.mockClear();
  refused.mockClear();
  offline.mockClear();
  let tab = initial;
  for (let i = 0; i < 2; i++) {
    const response = await post(formOf(tab), initial.refresh);
    expect(response.status).toBe(200);
    tab = { ...initial, form: (await response.json<{ form: Live["form"] }>()).form };
    expect(inboxFor).toHaveBeenNthCalledWith(i + 1, { caller: { kind: "person", id: "viewer" }, before, topology });
  }
  expect(inboxFor).toHaveBeenCalledTimes(2);
  expect(refused).not.toHaveBeenCalled();
  expect(offline).not.toHaveBeenCalled();
});

it("withholds the initial form and addresses when sign-out interrupts opening a tab", async () => {
  const { session, inboxFor, directory } = fixture(["known"], true);
  inboxFor.mockImplementationOnce(async () => {
    session.mockResolvedValue(undefined);
    return answer;
  });
  const result = await serveInbox(new Request(`${origin}/workspaces?live=open`), directory);
  expect(inboxFor).toHaveBeenCalledTimes(1);
  expect(result.status).toBe(401);
  expect((await result.text()).length).toBe(0);
});

it("reports complete, partial and unavailable coverage without naming a silent or refused workspace", async () => {
  for (const [names, coverage, count] of [
    [["known"], "known", 1],
    [["known", "unchecked-name"], "subtotal", 1],
    [["unchecked-name"], "unavailable", 0],
    [["private-name"], "known", 0],
  ] as const) {
    const raw = await fixture([...names], true).read("?live=open");
    const tab: Live = JSON.parse(raw);
    expect(tab.coverage).toBe(coverage);
    expect(tab.sockets.length).toBe(count);
    expect(raw.includes("unchecked-name") || raw.includes("private-name")).toBe(false);
  }
});

it("compares continuity only within one sign-in, person and exact requested scope", async () => {
  const { session, read, post } = fixture(["known"], true);
  const viewer = await session();
  if (!viewer) throw new Error("Missing viewer");
  const open = async (extra = ""): Promise<Live> => JSON.parse(await read(`?live=open${extra}`));
  const tab = await open();
  const same = async (extra = "") => (await open(extra)).continuity === tab.continuity;
  expect(/^[a-f0-9]{64}$/.test(tab.continuity)).toBe(true);
  expect(await same()).toBe(true);
  for (const filter of ["&workspace=known", "&topology=original", `&before=absent:${"a".repeat(64)}:100:10`]) {
    expect(await same(filter)).toBe(false);
  }
  expect(JSON.stringify([tab.sockets, tab.form, tab.refresh]).includes(tab.continuity)).toBe(false);
  expect((await post(formOf(tab, { continuity: tab.continuity }), tab.refresh)).status).toBe(400);
  expect((await post(formOf(tab, { csrf: tab.continuity }), tab.refresh)).status).toBe(403);
  session.mockResolvedValue({ ...viewer, person: "other" });
  expect(await same()).toBe(false);
  session.mockResolvedValue({ ...viewer, id: crypto.randomUUID() });
  expect(await same()).toBe(false);
});

it("renders actionable rows and the selected thread from the one checked workspace", async () => {
  const { read, post, inboxFor, offline, refused } = fixture();
  const tab: Live = JSON.parse(await read("?live=open"));
  inboxFor.mockResolvedValue(withThread());
  inboxFor.mockClear();
  offline.mockClear();
  refused.mockClear();
  const response = await post(formOf(tab, { delivery: "copy" }), tab.refresh);
  expect(response.status).toBe(200);
  const result = await response.json<{ fragment: string }>();
  expect(result.fragment.includes('class="mail-row"')).toBe(true);
  expect(result.fragment.includes('class="thread"')).toBe(true);
  expect(result.fragment.includes('name="csrf"')).toBe(true);
  expect(inboxFor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ delivery: "copy" }));
  expect(offline).not.toHaveBeenCalled();
  expect(refused).not.toHaveBeenCalled();
  expect((await post(formOf(tab, { history: "invalid" }), tab.refresh)).status).toBe(400);
  expect((await post(formOf(tab, { delivery: "copy", everything: "no" }), tab.refresh)).status).toBe(400);
});

it("keeps a changed selection out of the refreshed detail and clears a checked refusal", async () => {
  const { read, post, inboxFor } = fixture(["known"], true);
  const tab: Live = JSON.parse(await read("?live=open"));
  inboxFor.mockResolvedValueOnce(withThread());
  const changed = await post(formOf(tab, { delivery: "else" }), tab.refresh);
  const body = await changed.json<{ fragment: string }>();
  expect(body.fragment.includes('class="mail-detail"')).toBe(false);
  inboxFor.mockResolvedValueOnce(undefined);
  const lost = await post(formOf(tab, { delivery: "copy" }), tab.refresh);
  const result = await lost.json<{ removed: boolean; fragment?: string }>();
  expect(result.removed).toBe(true);
  expect(result.fragment === undefined).toBe(true);
});

it("keeps both admitted Older starts in refreshed navigation until one is refused", async () => {
  const { read, post, inboxFor, refused } = fixture(["known", "private-name"], true);
  inboxFor.mockResolvedValue(withThread());
  refused.mockResolvedValueOnce({ ...answer, entries: [], more: false });
  const start = `${entry.cursor.scope}:100:10`;
  const tab: Live = JSON.parse(await read(`?live=open&before=known:${start}&before=private-name:${start}`));
  async function refresh(form: Live["form"], workspace: string) {
    const res = await post(
      formOf({ ...tab, form }, { workspace, ...(workspace === "known" ? { delivery: "copy" } : {}) }),
      tab.refresh,
    );
    expect(res.status).toBe(200);
    return res.json<{ form: Live["form"]; fragment: string }>();
  }
  const first = await refresh(tab.form, "known");
  const hasBoth = (path: string) =>
    new URL(path.replaceAll("&amp;", "&"), origin).searchParams.getAll("before").length === 2;
  expect(hasBoth(first.fragment.match(/class="mail-back" href="([^"]+)"/)?.[1] ?? "")).toBe(true);
  expect(hasBoth(first.fragment.match(/class="mail-row"[^>]*><form method="post" action="([^"]+)"/)?.[1] ?? "")).toBe(
    true,
  );
  const dropped = await refresh(first.form, "private-name");
  const last = await refresh(dropped.form, "known");
  expect(last.fragment.includes("private-name")).toBe(false);
});

it("refreshes an individual receipt retry with its original command only for the same selection", async () => {
  const { read, post, inboxFor, chooseMail } = fixture(["known"], true);
  inboxFor.mockResolvedValue(withThread());
  const bulk = threadForm(await read(selectedPath), "Mark new messages received");
  chooseMail.mockRejectedValueOnce(new Error("Offline"));
  const location = redirect(await post(bulk.body, bulk.path));
  const before = threadForm(await read(location), "Try again");
  const report = new URLSearchParams(location).get("report") ?? "";
  const tab: Live = JSON.parse(await read("?live=open"));
  async function refresh(delivery: string) {
    const response = await post(formOf(tab, { delivery, report }), tab.refresh);
    expect(response.status).toBe(200);
    return (await response.json<{ fragment: string }>()).fragment;
  }
  const after = threadForm(await refresh("copy"), "Try again");
  expect(after.body.get("command") === before.body.get("command")).toBe(true);
  expect((await refresh("different")).includes("Try again")).toBe(false);
  expect(chooseMail).toHaveBeenCalledTimes(2);
});

it("keeps Done on navigation and live reads and rejects crossing into To deal with", async () => {
  const { read, post, inboxFor } = fixture(["known"], true);
  inboxFor.mockResolvedValue({ ...answer, entries: [{ ...entry, state: "done" }] });
  const html = await read("?segment=done&workspace=known");
  expect(html).toContain("A private copy");
  expect(html).toContain("segment=done&amp;workspace=known&amp;before=");
  expect(html).toContain('href="/workspaces?segment=open&amp;workspace=known"');
  expect(html).toContain('name="segment" value="done"');
  const tab: Live = JSON.parse(await read("?live=open&segment=done&workspace=known"));
  expect(tab.refresh).toContain("segment=done");
  inboxFor.mockClear();
  expect((await post(formOf(tab), tab.refresh.replace("segment=done", "segment=open"))).status).toBe(403);
  expect(inboxFor).not.toHaveBeenCalled();
  expect((await post(formOf(tab), tab.refresh)).status).toBe(200);
  expect(inboxFor).toHaveBeenCalledWith(expect.objectContaining({ segment: "done" }));
});

it("keeps old combined boundaries separate from both fresh segment links", async () => {
  const { read, inboxFor } = fixture(["known"], true);
  const html = await read(`?before=${boundary}`);
  expect(html).toContain("Older mail from both views");
  expect(html).toContain('href="/workspaces?segment=open"');
  expect(html).toContain('href="/workspaces?segment=done"');
  expect(html).toContain('action="/workspaces?in=known&amp;delivery=copy&amp;before=');
  expect(html).toContain('href="/workspaces?retry=1&amp;before=');
  expect(inboxFor).toHaveBeenCalledWith({
    caller: { kind: "person", id: "viewer" },
    before: { scope: "a".repeat(64), at: 100, sequence: 10 },
  });
});

it("keeps checked combined forms after the last boundary disappears, without echoing the refused name", async () => {
  const { read, post, chooseMail, inboxFor } = fixture(["known", "private-name"], true);
  inboxFor.mockResolvedValue({ ...answer, entries: [{ ...entry, state: "done" }], unread: 0 });
  const old = `before=private-name:${"a".repeat(64)}:100:10`;
  const html = await read(`?${old}`);
  expect(html).not.toContain("private-name");
  expect(html).toContain("Older mail from both views");
  expect(html).toContain("A private copy");
  expect(html).toContain("retry=1&amp;combined=1");
  expect(html).toContain("delivery=copy&amp;combined=1");
  const body = choice(html);
  expect((await post(body)).status).toBe(403);
  expect(chooseMail).not.toHaveBeenCalled();
  const result = await post(body, "/workspaces?in=known&delivery=copy&combined=1");
  expect(result.headers.get("location")).toBe("/workspaces?in=known&delivery=copy&combined=1");
  expect(await read("?retry=1&combined=1")).toContain("A private copy");
  for (const query of [old, "combined=1"]) {
    const tab: Live = JSON.parse(await read(`?live=open&${query}`));
    expect(tab.refresh).toBe("/workspaces?live=refresh&combined=1");
    expect(JSON.stringify(tab)).not.toContain("private-name");
    inboxFor.mockClear();
    expect((await post(formOf(tab), "/workspaces?live=refresh")).status).toBe(403);
    expect(inboxFor).not.toHaveBeenCalled();
    const refresh = await post(formOf(tab), tab.refresh);
    expect(refresh.status).toBe(200);
    const { fragment } = await refresh.json<{ fragment: string }>();
    expect(fragment).toContain("delivery=copy&amp;combined=1");
    expect(fragment).not.toContain("private-name");
    expect(inboxFor).toHaveBeenCalledExactlyOnceWith({ caller: { kind: "person", id: "viewer" } });
  }
  inboxFor.mockResolvedValue(undefined);
  expect(await read("?combined=1")).not.toContain("A private copy");
});
