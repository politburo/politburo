import { instant, normaliseTopology, positionId, type WorkspaceTree } from "@politburo/core";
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
    "Retired positions (1)",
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
  expect(html).toContain('id="position-old"');
});
it("clears a selection that no longer exists without echoing it", async () => {
  const html = await page("removed-key");
  expect(html).not.toContain("removed-key");
  expect(html).not.toContain('aria-current="page"');
  expect(html).toContain("Position no longer available");
});
