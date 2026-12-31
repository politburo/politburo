import { expect, it } from "vitest";
import { made } from "../../test-support/topology/topology-world.ts";
import { positionId } from "../position-id/position-id.ts";
import { storedPositionKey, storedTeamPath } from "../topology-document/topology-document.ts";
import { orderedSelection, teamPositions } from "./expansion.ts";

const team = storedTeamPath.parse("app/tools");
function entry(key: string, id: string) {
  return { key: storedPositionKey.parse(key), id: made(positionId(id)) };
}
const lead = entry("app/tools/lead", "c");
const numbered = [
  lead,
  entry("app/tools/worker-1", "a"),
  entry("app/tools/sub/worker", "b"),
  entry("tools/worker", "d"),
];
const joined = [entry("app/tools/pool.oak-hare", "Z"), entry("app/tools/sub/pool.oak-hare", "e")];

it("takes only the team's own positions and open group ids, in binary id order", () => {
  expect(teamPositions(team, { kind: "person", person: "owner" }, numbered, joined)).toEqual(["Z", "a", "c"]);
  expect(teamPositions(team, { kind: "position", position: lead.id, generation: 2 }, numbered, joined)).toEqual([
    "Z",
    "a",
  ]);
});
it("orders a selection without changing the request, collapsing duplicates or substituting generations", () => {
  const first = { position: lead.id, generation: 1 };
  const next = { position: lead.id, generation: 2 };
  const other = { position: made(positionId("Z")), generation: 3 };
  const request = [first, other, next];
  expect(orderedSelection(request)).toEqual([other, first, next]);
  expect(request).toEqual([first, other, next]);
});
