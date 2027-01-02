import { expect, it } from "vitest";
import { readTreeQuery } from "./query.ts";

const query = (scope: string) => readTreeQuery(new URLSearchParams(`workspace=studio&with=me&${scope}`));
const position = "topology=build&position=new";

it("requires an explicit choice to address the position instead of its current session", () => {
  const latest = query(position);
  expect(latest).toEqual({ selection: "new", scope: { topology: "build", position: "new" } });
  expect(query(`${position}&address=position`)).toEqual({ ...latest, address: "position" });
});

it("never widens an incomplete, duplicate, historical or team choice to a send", () => {
  for (const scope of [
    "address=position",
    "topology=build&address=position",
    "topology=build&team=app&address=position",
    `${position}&address=position&address=position`,
    `${position}&address=group`,
    `${position}&address=position&history=${"a".repeat(64)}:1:1`,
  ])
    expect(query(scope)).toBeUndefined();
});
