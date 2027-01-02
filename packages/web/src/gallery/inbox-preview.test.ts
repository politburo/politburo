import { positionId, topologyName } from "@politburo/core";
import { expect, it } from "vitest";
import { presentInbox } from "../inbox/inbox-presenter.ts";
import { sampleInbox } from "./inbox-samples.ts";

it("colours a returned recipient only from the same workspace, topology and position, without a listener dot", () => {
  const view = sampleInbox("filled");
  const [incoming, returned] = view.page.entries;
  const other = positionId("b914c701-03ad-401a-945d-8cdb1b3d6307");
  const team = topologyName("other");
  if (
    !incoming ||
    !returned ||
    returned.state !== "returned" ||
    incoming.sender.kind !== "position" ||
    !team.ok ||
    !other.ok
  )
    throw Error("Missing example");
  for (const [patch, match] of [
    [{ workspace: incoming.workspace }, true],
    [{}, false],
    [{ workspace: incoming.workspace, topology: team.value }, false],
    [{ workspace: incoming.workspace, recipient: other.value }, false],
  ] as const) {
    const { rows } = presentInbox(
      { ...view, page: { ...view.page, entries: [incoming, { ...returned, ...patch }] } },
      new Date(),
    );
    expect(rows[1]?.mail.currentSenderRole).toEqual(match ? incoming.currentSenderRole : undefined);
    expect(rows[1]?.mail.currentSenderListening).toBeUndefined();
  }
});
