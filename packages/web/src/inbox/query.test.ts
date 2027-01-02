import { expect, it } from "vitest";
import { inboxPath, readScope } from "./query.ts";

const before = `shop:${"a".repeat(64)}:100:42`;
it("opens To deal with on a fresh visit and keeps new segment choices explicit", () => {
  expect(readScope(new URLSearchParams())).toEqual({ segment: "open", before: new Map() });
  for (const segment of ["open", "done"]) {
    const scope = readScope(new URLSearchParams({ segment, workspace: "shop", topology: "orders", before }));
    if (!scope) throw new Error("Missing scope");
    const next = new URL(inboxPath(scope, { retry: "1" }), "https://example.invalid");
    expect(next.searchParams.get("segment")).toBe(segment);
    expect(readScope(next.searchParams)).toEqual(scope);
  }
});

it("keeps a valid Older link from the combined inbox in the original scope", () => {
  const old = readScope(new URLSearchParams({ before }));
  if (!old) throw new Error("Missing combined page");
  expect(old.segment).toBeUndefined();
  for (const extra of [{ retry: "1" }, { in: "shop", delivery: "one" }, { live: "refresh" }, { reply: "1" }]) {
    const path = new URL(inboxPath(old, extra), "https://example.invalid");
    expect(path.searchParams.has("segment")).toBe(false);
    expect(path.searchParams.get("before")).toBe(before);
    expect(readScope(path.searchParams)).toEqual(old);
  }
});

it.each([
  "combined=",
  "combined=0",
  "combined=1&combined=1",
  "combined=1&segment=open",
  "combined=1&segment=done",
  `combined=1&before=${before}`,
  "segment=",
  "segment=all",
  "segment=sent",
  "segment=done&segment=open",
  "segment=done&workspace=&workspace=shop",
  "segment=open&topology=&topology=orders",
  "before=",
  "before=bad",
  "segment=done&before=bad",
])("refuses malformed list scope %s", (query) => {
  expect(readScope(new URLSearchParams(query))).toBeUndefined();
});
