import { instant, normaliseTopology, parsePositionKey, positionId, Secret, type WorkspaceTree } from "@politburo/core";
import { expect, it } from "vitest";
import { readTreeQuery } from "./query.ts";
import { presentTree } from "./workspace-tree-presenter.ts";
import { treePage } from "./workspace-tree-route.tsx";

function checked<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error("Invalid fixture");
  return result.value;
}
const doc = checked(
  normaliseTopology({
    topology: "build",
    teams: {
      app: { teams: { nested: { lead: { role: "lead" } } } },
      review: { workers: { role: "worker", up_to: 5 } },
    },
  }),
);
const live = doc.positions[0];
const group = doc.groups?.[0];
if (!live || !group) throw new Error("Missing fixture");
const common = {
  key: live.key,
  team: live.team,
  role: live.role,
  listening: false,
  present: false,
  unread: 0,
  unattended: true,
};
const tree: WorkspaceTree = {
  at: checked(instant(30000)),
  topologies: [
    {
      ...doc,
      name: doc.topology,
      groups: [{ ...group, ceiling: group.up_to, occupied: 0 }],
      positions: [
        {
          ...common,
          id: checked(positionId("outgoing")),
          key: checked(parsePositionKey("app/nested/outgoing")),
          state: "draining",
          unattended: false,
          drainEndsBy: checked(instant(60000)),
        },
        {
          ...common,
          id: checked(positionId("prior")),
          key: checked(parsePositionKey("app/nested/prior")),
          state: "retired",
          retiredIn: 1,
          unread: 2,
          reason: "unread_without_listener",
        },
        {
          ...common,
          id: checked(positionId("old")),
          state: "retired",
          retiredIn: 2,
          unread: 1,
          reason: "unread_without_listener",
          takenUnfinished: 2,
        },
        {
          ...common,
          id: checked(positionId("new")),
          state: "bound",
          present: true,
          reason: "lapse",
          generation: 2,
          lastHeardAt: checked(instant(29000)),
        },
      ],
    },
  ],
};
const page = (selection?: string) =>
  treePage(
    { tree, person: "viewer", workspace: "studio", selection },
    { stylesheet: "/theme", turbo: "/tree.js" },
  ).text();
it("links to each id and keeps empty groups, independent contact states and both reasons", async () => {
  const html = await page("new");
  for (const value of [
    "Group · workers",
    "0 of 5",
    "Retired positions (2)",
    "Listening lapsed",
    "Unread without a listener",
    "Not listening",
    "Present",
    "Last asked",
    "Last heard",
    "Never asked",
    "position=old",
    "position=new",
  ])
    expect(html).toContain(value);
  expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  expect(html).not.toContain("<form");
});
it("opens retired detail by id without substituting its current namesake", async () => {
  const html = await page("old");
  expect(html).toContain("Retired in version 2");
  expect(html).toContain("Unfinished receipts");
  expect(html.split("<article>")[1]).not.toMatch(/Never asked|Never heard|May direct/);
  expect(html.match(/Unavailable/g)).toHaveLength(2);
  expect(html).toContain('id="position-old"');
});
it("clears a selection that no longer exists without echoing it", async () => {
  const html = await page("removed-key");
  expect(html).not.toContain("removed-key");
  expect(html).not.toContain('aria-current="page"');
  expect(html).toContain("Position no longer available");
});

it("shows current lead authority but no direct grant during drain", async () => {
  expect((await page("new")).split("<article>")[1]).toContain("May direct");
  const draining = await page("outgoing");
  expect(draining).toContain("Draining");
  expect(draining).toContain("in 30 s");
  expect(draining).toContain("Drain ends by");
  expect(draining.split("<article>")[1]).not.toContain("May direct");
});

it("keeps zero-unread lapse and each retired warning in the closed summaries", async () => {
  const html = await page();
  function summary(id: string) {
    const content = html.split(`data-branch="${id}"`)[1]?.split("</summary>")[0];
    expect(content).toContain("<summary ");
    return content;
  }
  for (const id of ["build/app/nested", "build/app", "build"])
    expect(summary(id)).toContain("build / app/nested/lead · ");
  expect(summary("build")).toContain("Listening lapsed");
  expect(summary("build:retired")).toContain("Unread without a listener");
  expect(summary("build")).toContain("build / app/nested/prior · ");
  expect(summary("build")).toContain("build / app/nested/lead · ");
  for (const name of ["prior", "lead"]) expect(summary("build:retired")).toContain(`build / app/nested/${name} · `);
});

it("retains both Older boundaries and the team choice, resetting history on a change", async () => {
  const params = new URLSearchParams("workspace=studio&with=me&topology=build&team=app&subteams=1");
  const query = readTreeQuery(params);
  if (!query) throw new Error("Missing team query");
  const older = { scope: "a".repeat(64), incoming: 321, outgoing: 456 };
  const conversation = {
    admissionTopology: doc.topology,
    entries: [],
    older,
    searchedThrough: checked(instant(20000)),
  };
  const view = { ...query, person: "viewer", workspace: "studio", tree: { ...tree, conversation } };
  const model = presentTree(view);
  expect(model.thread?.empty).toBe(
    "None of the messages searched so far were with this team. Searched back to 1970-01-01 00:00:20 UTC.",
  );
  const next = readTreeQuery(new URL(model.thread?.older ?? "", "https://example.org").searchParams);
  expect(next).toEqual({ ...query, before: older });
  const previous = presentTree({ ...view, ...next });
  expect(previous.thread?.latest).toBe(`/workspaces/tree?${params}`);
  expect(previous.refresh).toBe(model.thread?.older);
  expect(previous.back).toBe("/workspaces/tree?workspace=studio#scope-build/app");
  expect(previous.thread?.toggle?.href).toBe("/workspaces/tree?workspace=studio&with=me&topology=build&team=app");
  const html = await treePage(view, { stylesheet: "/theme", turbo: "/tree.js" }).text();
  expect(html).not.toMatch(/No messages|<form|<textarea/);
  expect(html).toContain(">Older</a>");
});

it("rejects ambiguous or incomplete thread selections without widening the read", () => {
  for (const query of [
    "team=app",
    "with=me&team=app",
    "with=me&position=new",
    "with=me&topology=build&team=app&position=new",
    "with=me&subteams=1",
    "with=me&history=bad",
    "with=me&with=me",
    "with=me&topology=build&team=app&subteams=0",
    "with=me&extra=1",
  ])
    expect(readTreeQuery(new URLSearchParams(`workspace=studio&${query}`))).toBeUndefined();
});

it("keeps results and check-only recovery on a retired position without offering a new send", async () => {
  const query = readTreeQuery(new URLSearchParams("workspace=studio&with=me&topology=build&position=prior"));
  if (!query) throw new Error("Missing query");
  const send = {
    direct: false,
    latest: "/latest",
    alternate: undefined,
    unconfirmed: false,
    recovery: { prefix: "sample", check: new Secret("sample") },
  };
  const view = {
    ...query,
    person: "viewer",
    workspace: "studio",
    tree: { ...tree, conversation: { admissionTopology: doc.topology, entries: [] } },
  };
  const assets = { stylesheet: "/theme", turbo: "/tree.js" };
  const page = await treePage({ ...view, send: { ...send, form: undefined } }, assets).text();
  expect(page).toContain("data-earlier");
  expect(page).not.toMatch(/textarea|Write to|Retry identical/);
  const form = {
    label: "session 2",
    command: "2:sample",
    id: "sample",
    draft: "sample",
    previous: "sample",
    csrf: new Secret("sample"),
    notice: "Message refused.",
    kind: "inform",
    reference: "",
    fresh: false,
    body: "Text before retirement",
    state: "refused",
    readOnly: true,
  } as const;
  const result = await treePage({ ...view, send: { ...send, form } }, assets).text();
  expect(result).toContain("Text before retirement");
  expect(result).toContain("Message refused.");
  expect(result).not.toMatch(/textarea|Write another|Retry identical|Choose a recipient again/);
});

it("gives a position one With me link and equivalent contact text", async () => {
  const html = await page("new");
  expect(html.split("</nav>")[0]).not.toContain('href="/workspaces/tree?workspace=studio&amp;position=new"');
  expect(html).toContain('id="position-new"');
  expect(html).toContain('href="/workspaces/tree?workspace=studio&amp;with=me&amp;topology=build&amp;position=new"');
  expect(html).toContain("Not listening · Present");
  expect(html).toContain('aria-label="Find');
  expect(html).toContain('aria-label="Toggle build/app/nested"');
  expect(html).toContain('aria-label="With me · build/app/nested"');
});

it("clamps a future waiting time and gives a recorded lapse priority over unread age", () => {
  const topology = tree.topologies[0];
  const current = topology?.positions.at(-1);
  if (!topology || !current) throw new Error("Missing position");
  const signal = (reason: "unread_without_listener" | "lapse", since: number) => {
    const row = { ...current, unread: 2, reason, waitingSince: checked(instant(since)) };
    return presentTree({
      person: "viewer",
      workspace: "studio",
      selection: current.id,
      tree: { at: checked(instant(7200000)), topologies: [{ ...topology, positions: [row] }] },
    }).selected?.warning;
  };
  expect(signal("unread_without_listener", 7300000)).toBe("<1m");
  expect(signal("unread_without_listener", 60000)).toBe("1h");
  expect(signal("unread_without_listener", 6600000)).toBe("10m");
  expect(signal("lapse", 0)).toBe("Lapsed");
});

it("returns from With me to the name and marks only the name current", async () => {
  const query = readTreeQuery(new URLSearchParams("workspace=studio&with=me&topology=build&position=new"));
  if (!query) throw new Error("Bad query");
  const view = {
    ...query,
    person: "viewer",
    workspace: "studio",
    tree: { ...tree, conversation: { admissionTopology: doc.topology, entries: [] } },
  };
  expect(presentTree(view).back).toBe("/workspaces/tree?workspace=studio#position-new");
  const html = await treePage(view, { stylesheet: "/theme", turbo: "/tree.js" }).text();
  expect(html).toContain('id="position-new" aria-current="page"');
  expect(html.match(/aria-current="page"/g)).toHaveLength(1);
});

it("gives snapshot times and separates a lapsed listener from unread mail", async () => {
  const detail = (await page("new")).split("<article>")[1];
  expect(detail).toContain("1 s ago");
  expect(detail).toContain('datetime="1970-01-01T00:00:29.000Z"');
  expect(detail).toContain("It has not asked again since.");
  expect(detail).not.toContain("<dt>Listener");
  expect(detail).not.toContain("<dt>Presence");
  expect((await page("old")).split("<article>")[1]).not.toContain("Open its session");
});
