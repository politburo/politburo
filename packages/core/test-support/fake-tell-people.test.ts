import { describe, expect, it } from "vitest";
import { FakeTellPeople } from "./fake-tell-people.ts";
import { describeTellPeopleContract, sampleTelling } from "./tell-people-contract.ts";

describeTellPeopleContract("fake telling", () => new FakeTellPeople());

describe("fake telling", () => {
  it("records each telling, repeats included, in the order given, and fails only the one after failNext", async () => {
    const tellPeople = new FakeTellPeople();
    await tellPeople.tell(sampleTelling("alpha"));
    tellPeople.failNext();
    await expect(tellPeople.tell(sampleTelling("beta"))).rejects.toThrow("told to fail");
    await tellPeople.tell(sampleTelling("alpha"));

    expect(tellPeople.told.map((each) => each.topology)).toEqual(["alpha", "alpha"]);
  });
});
