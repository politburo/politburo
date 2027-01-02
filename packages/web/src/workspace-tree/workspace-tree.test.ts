import { instant, normaliseTopology, parsePositionKey, positionId, type WorkspaceTree } from "@politburo/core";
import { expect, it } from "vitest";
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
  treePage({ tree, workspace: "studio", selection }, { stylesheet: "/theme", turbo: "/tree.js" }).text();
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
  expect(html).not.toMatch(/Never asked|Never heard|May direct/);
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
  expect(await page("new")).toContain("May direct");
  const draining = await page("outgoing");
  expect(draining).toContain("lead · Draining");
  expect(draining).toContain("Drain ends by");
  expect(draining).not.toContain("May direct");
});

it("keeps zero-unread lapse and each retired warning in the closed summaries", async () => {
  const html = await page();
  function summary(id: string) {
    const content = html.split(`data-branch="${id}"`)[1]?.split("</summary>")[0];
    expect(content).toContain("<summary>");
    return content;
  }
  for (const id of ["build/app/nested", "build/app", "build"])
    expect(summary(id)).toContain("build / app/nested/lead · Listening lapsed");
  expect(summary("build")).toContain("and 2 more");
  for (const name of ["prior", "lead"])
    expect(summary("build:retired")).toContain(`build / app/nested/${name} · Unread without a listener`);
});
