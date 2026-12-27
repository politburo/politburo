import { describe, expect, it } from "vitest";
import {
  addedPersonAnswer,
  addPersonRequest,
  allowanceAnswer,
  isDeploymentOperation,
  isPersonName,
  listedPeopleAnswer,
  listPeopleRequest,
  PERSON_NAME_MAX_LENGTH,
  PERSON_WORKSPACES_MAX,
  previewRemovalRequest,
  removalAnswer,
  removePersonRequest,
  setAllowanceRequest,
} from "./deployment-people.ts";

const PERSON = "p-0b8f4c2e-1d3a-4e5f-9a7b-6c5d4e3f2a1b";
const TOKEN = `pbp1.${PERSON}.1.${"ab".repeat(32)}`;

describe("a person's name", () => {
  it("is taken at its bound, counted in characters, and refused past it", () => {
    expect(isPersonName("n".repeat(PERSON_NAME_MAX_LENGTH))).toBe(true);
    expect(isPersonName("n".repeat(PERSON_NAME_MAX_LENGTH + 1))).toBe(false);
    // One character of two UTF-16 units counts once.
    expect(isPersonName("😀".repeat(PERSON_NAME_MAX_LENGTH))).toBe(true);
  });

  it("is refused blank, with a control character, or not well formed", () => {
    for (const name of ["", "   ", "Eve\u001b[2J", "Eve\nMallory", "Eve\u0085", "\ud800"]) {
      expect(isPersonName(name), JSON.stringify(name)).toBe(false);
    }
    expect(isPersonName("Ada Lovelace")).toBe(true);
  });

  it("is refused with a character a reader cannot see, and kept with those ordinary names need", () => {
    // A zero-width space, a word joiner, a byte order mark, a soft hyphen, a right-to-left override, a line separator and a tag.
    for (const hidden of ["\u200b", "\u2060", "\ufeff", "\u00ad", "\u202e", "\u2028", "\u{e0041}"]) {
      expect(isPersonName(`Bea${hidden} Smith`), JSON.stringify(hidden)).toBe(false);
    }
    // The joiners and marks of names in several scripts, an emoji's selector and a family of joined emoji.
    for (const kept of [
      "\u0645\u200c\u0646",
      "\u0915\u094d\u200d\u0937",
      "Bea\u200e",
      "Bea \u2764\ufe0f",
      "\u{1f468}\u200d\u{1f469}",
    ]) {
      expect(isPersonName(kept), JSON.stringify(kept)).toBe(true);
    }
  });
});

describe("add_person's request", () => {
  it("takes a name and a command id, and nothing more or less", () => {
    expect(addPersonRequest.safeParse({ name: "Ada", commandId: "add-ada" }).success).toBe(true);
    for (const body of [
      { name: "Ada" },
      { commandId: "add-ada" },
      { name: "Ada", commandId: "add-ada", workspace: "build" },
      { name: "Ada", commandId: "-add" },
      { name: "Ada", commandId: "a".repeat(65) },
      { name: "", commandId: "add-ada" },
    ]) {
      expect(addPersonRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
    expect(addPersonRequest.safeParse({ name: "Ada", commandId: "a".repeat(64) }).success).toBe(true);
  });
});

describe("a person's allowance (#470 part 4)", () => {
  it("is sent with add_person as a number of workspaces at its bounds and a yes or no, either or neither", () => {
    const add = { name: "Ada", commandId: "add-ada" };
    for (const allowance of [
      { workspaces: 0 },
      { workspaces: PERSON_WORKSPACES_MAX },
      { raisesLimits: "yes" },
      { raisesLimits: "no", workspaces: 3 },
    ]) {
      expect(addPersonRequest.safeParse({ ...add, ...allowance }).success, JSON.stringify(allowance)).toBe(true);
    }
    for (const allowance of [
      { workspaces: -1 },
      { workspaces: PERSON_WORKSPACES_MAX + 1 },
      { workspaces: 1.5 },
      { workspaces: "3" },
      { raisesLimits: "maybe" },
      { raisesLimits: true },
    ]) {
      expect(addPersonRequest.safeParse({ ...add, ...allowance }).success, JSON.stringify(allowance)).toBe(false);
    }
  });

  it("is set by set_allowance, which names a person, a command id and one value or both, and nothing more", () => {
    const set = { person: PERSON, commandId: "allow-ada" };
    for (const allowance of [
      { workspaces: 0 },
      { workspaces: PERSON_WORKSPACES_MAX },
      { raisesLimits: "no" },
      { workspaces: 2, raisesLimits: "yes" },
    ]) {
      expect(setAllowanceRequest.safeParse({ ...set, ...allowance }).success, JSON.stringify(allowance)).toBe(true);
    }
    for (const body of [
      set,
      { ...set, workspaces: PERSON_WORKSPACES_MAX + 1 },
      { ...set, workspaces: -1 },
      { ...set, raisesLimits: "maybe" },
      { ...set, workspaces: 1, name: "Ada" },
      { person: PERSON, workspaces: 1 },
      { commandId: "allow-ada", workspaces: 1 },
      { person: "owner", commandId: "allow-ada", workspaces: 1 },
    ]) {
      expect(setAllowanceRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("is answered as it then is, and listed with each person, or not by a host from before it", () => {
    expect(allowanceAnswer.safeParse({ person: PERSON, name: "Ada", workspaces: 2, raisesLimits: "no" }).success).toBe(
      true,
    );
    expect(allowanceAnswer.safeParse({ person: PERSON, name: "Ada", workspaces: 2 }).success).toBe(false);
    const listed = (person: Record<string, unknown>) =>
      listedPeopleAnswer.safeParse({ people: [person], workspaces: [] }).success;
    expect(listed({ person: PERSON, name: "Ada", removed: false, workspaces: 2, raisesLimits: "yes" })).toBe(true);
    expect(listed({ person: PERSON, name: "Ada", removed: false })).toBe(true);
    expect(listed({ person: PERSON, name: "Ada", removed: false, workspaces: -1, raisesLimits: "yes" })).toBe(false);
    expect(listed({ person: PERSON, name: "Ada", removed: false, workspaces: 2, raisesLimits: "maybe" })).toBe(false);
  });
});

describe("list_people's request", () => {
  it("is an empty object", () => {
    expect(listPeopleRequest.safeParse({}).success).toBe(true);
    expect(listPeopleRequest.safeParse({ all: true }).success).toBe(false);
  });
});

describe("the answers", () => {
  it("read a person token by its shape, so hostile text in one is refused", () => {
    expect(addedPersonAnswer.safeParse({ person: PERSON, name: "Ada", token: TOKEN }).success).toBe(true);
    expect(addedPersonAnswer.safeParse({ person: PERSON, name: "Ada", token: `${TOKEN}\u202e` }).success).toBe(false);
    expect(addedPersonAnswer.safeParse({ person: `${PERSON}x`, name: "Ada", token: TOKEN }).success).toBe(false);
  });

  it("read a workspace with or without its usage, and a list cut short", () => {
    expect(
      listedPeopleAnswer.safeParse({
        people: [{ person: PERSON, name: "Ada", removed: false }],
        workspaces: [
          { workspace: "w1", maker: PERSON, opened: true, usage: { positionsHeard: 2, writtenInDay: 40 } },
          { workspace: "w2", maker: PERSON, opened: false },
        ],
        stoppedShort: { asked: 50, of: 51 },
      }).success,
    ).toBe(true);
    expect(
      listedPeopleAnswer.safeParse({
        people: [],
        workspaces: [{ workspace: "w1", maker: PERSON, opened: true, usage: { positionsHeard: -1, writtenInDay: 0 } }],
      }).success,
    ).toBe(false);
  });
});

describe("a removal's pages", () => {
  it("ask after a workspace, and answer the next, each a name of one character or more", () => {
    expect(previewRemovalRequest.safeParse({ person: PERSON, after: "w1" }).success).toBe(true);
    expect(previewRemovalRequest.safeParse({ person: PERSON, after: "" }).success).toBe(false);
    expect(removePersonRequest.safeParse({ person: PERSON, commandId: "c1", after: "w1" }).success).toBe(true);
    expect(removePersonRequest.safeParse({ person: PERSON, commandId: "c1", after: "" }).success).toBe(false);
    const page = { person: PERSON, name: "Ada", workspaces: [], unanswered: [] };
    expect(removalAnswer.safeParse({ ...page, next: "w1" }).success).toBe(true);
    expect(removalAnswer.safeParse({ ...page, next: "" }).success).toBe(false);
    expect(removalAnswer.safeParse(page).success).toBe(true);
  });
});

describe("the deployment's operations", () => {
  it("are add_person, set_allowance and list_people, and no workspace's", () => {
    expect(isDeploymentOperation("add_person")).toBe(true);
    expect(isDeploymentOperation("set_allowance")).toBe(true);
    expect(isDeploymentOperation("list_people")).toBe(true);
    expect(isDeploymentOperation("apply_topology")).toBe(false);
  });
});
